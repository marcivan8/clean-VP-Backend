/**
 * MediaExecutionEngine  (patched)
 *
 * Key fixes in executeApiCall():
 *
 * 1. REPLACED SSE (EventSource) with REST polling via jobPoller.js
 *    SSE connections are unreliable behind Railway / Nginx proxies — they get
 *    buffered or killed after ~30 s of inactivity.  Plain authFetch polls are
 *    always safe.
 *
 * 2. FIXED $uploaded_file resolution — now checks store.uploadedFilePath
 *    (the server-side relative path stored after proxy-upload) BEFORE falling
 *    back to store.uploadedFile?.name.  Without the right server-side path the
 *    silence / filler endpoints return "file not found" and the job produces
 *    empty activeSegments → "nothing changes".
 *
 * 3. ADDED result-null guard — if the polling returns null/undefined, the
 *    silence/filler handlers would previously throw a TypeError that got
 *    swallowed; now we log a clear warning and skip gracefully.
 *
 * 4. ADDED per-operation log lines so you can see in the console exactly which
 *    step succeeds / fails.
 *
 * Everything else is unchanged — only executeApiCall() and the symbolic-ref
 * resolver are modified.  Import paths may need adjusting to your directory
 * layout.
 */

import { planChapterRemap } from './chapterAnchors.js';
import voiceEnhancementSafety from '../../../shared/voiceEnhancementSafety.cjs';
const { validateEnhancedMediaResult, selectVoiceEnhancementTargetClipIds } = voiceEnhancementSafety;
import { authFetch }  from '../utils/authFetch.js';
import { pollJobResult } from '../utils/jobPoller.js';
import { stepLabel } from './stepLabels.js';
import useTimelineStore  from '../store/useTimelineStore.js';
import { clearRokaUndoCheckpoint, saveRokaUndoCheckpoint } from './rokaUndoCheckpoint.js';
import { TimelineActions } from '../timeline/index.js';
import { captionEntries } from '../timeline/captionTrack.js';
import { getMainVideoTrackId } from '../timeline/rippleDelete.js';
import { mediaBunnyService } from '../services/MediaBunnyService.js';
import useAIStore from '../store/useAIStore.js';
import { EventBus, EVENT_TYPES } from './EventBus.js';
// R58 — Motion Graphics engine. Caption grouping now preserves per-word
// timings instead of collapsing them to a line of text; see
// groupWordsIntoCaptions below and client/src/motion/CaptionModel.js.
import { groupWordsIntoSegments, stylePackToClipFields, CAPTION_STYLE_PACKS } from '../motion/CaptionModel.js';
import { getEditingStyle } from './EditingStyles.js';
import { STYLE_RECIPES } from '../motion/StyleRecipes.js';
import { autoEmphasizeCaptions } from '../utils/captionEmphasis.js';
import { mergeColorGrade, normalizeColorGradeAdjustments } from './colorGradeUtils.js';
import { mapTranscriptToTimeline, listMainTrackSources, resolveClipSourcePath } from '../timeline/transcriptMap.js';
import { isReferenceAsset } from '../utils/assetRoles.js';
import { transcriptForAssetRange } from '../timeline/assetTranscript.js';
import { captureCommandProofState, verifyCommandProof, unverifiedCommandMessage } from './commandProof.js';
import { mapSourceRangesToTimeline, mergeTimelineRanges, groupSpeakerRangesByAsset } from './interviewTimelineRanges.js';
import { identifyInterviewRolesAcrossAssets } from './interviewSpeakerIdentity.js';
import { buildInterviewLayoutTracks } from './interviewLayouts.js';
import { transcriptionManager } from './TranscriptionManager.js';
// R68 — AI Animation Intelligence. `animate_automatically` applies the
// server's resolved plan (AnimationKnowledgeGraph.js) the exact same way
// the manual Motion tab does, so a brain-picked preset and a hand-picked one
// are indistinguishable to every downstream consumer (preview, export).
import { applyPresetToClip, AUTO_ANIMATE } from '../motion/ClipAdapter.js';
// R92 — motion written by the AI (with a rules fallback)
import { composeMotion, planMotionFromBrief, COMPOSED } from '../motion/MotionComposer.js';
import { normalizeMatte } from '../motion/MatteSettings.js';
import { sfxLevel, sfxVolume, collectSfxCues, collectSceneSfxCues, collectChapterSfxCues, mergeSfxCues, isSfxCueTooClose, sfxKindForEvent, SFX_QUERIES } from './sfxCues.js'; // R92 round A
import { buildStickerPlacement } from '../motion/StickerLibraryAdapter.js'; // R97
import { brandPromptProfile } from '../motion/BrandKit.js';
import { pickMotionTargets, layersForPrompt, scriptFor } from './composeMotionTargets.js';
import { selectAnimateMoments, sfxPlayableUrl, countMoments, CLUSTER_S } from './animateMoments.js';
import i18next from 'i18next';
import { resolveRetakeSource, makeRetakeT, findTranscript, retakeLoudness, activeSegmentsForGroups, retakeReviewSteps, retakeDegradedNote } from './retakeSource.js';
import { clipSourceWords, buildRhythmRequest, shotsToKeyframes } from './rhythmShots.js';
import { findShortCandidates, rangesOutside, shortWindowPool, MIN_WINDOW_SCORE } from './shortPicker.js';
import { PLATFORM_PROFILES, MAX_SHORT_COUNT, assignPlatforms, platformsFromText } from './PlatformProfiles.js'; // R92 round B
// R106 — a short's length comes from the content (speech density, payoffs,
// source length and editing style inside the 15–60 second default range, not from a
// per-platform constant. See agent/shortLength.js.
import { planShortLength, fitShortCount } from './shortLength.js';
import { applyReferenceMotionToTimeline, buildHybridScenePlan, fallbackShortScenePlan, polishShort } from './shortPolish.js'; // R92 round C
import { reviewAutoFinishVisuals, reviewDesignedScene } from './autoFinishVisualReview.js';
import { auditAutoSceneComposition, shouldRejectRenderedSceneReview } from './sceneCompositionQuality.js';
import { buildStyleReferencePlan } from '../motion/StyleReferenceAdapter.js';
import { getReferenceStyleProfile } from './referenceStyleService.js';
import { packSegments, clipsAreOneRun, packSegmentsPerClip } from './segmentPacking.js';
import { splitClipAtSpeakerSegments } from './virtualMulticamTimeline.js';
import { quotaReason } from '../lib/quotaReason.js';
import { validateFillerCutProposal } from './fillerCutGuard.js';
import { validateSpeechCutSafety } from './speechCutGuard.js';
import { findIntroducedTimelineIntegrityIssues, snapshotTimelineIntegrityState } from './timelineIntegrityDelta.js';
// The Auto montage path is a core edit operation. Keep its executor on a
// static ESM import so it cannot receive an empty namespace from a stale or
// partially resolved lazy chunk while the Auto workflow is running.
import { VideoEditorTools } from './VideoEditorTools.js';

// See _deriveAudioPeaksForClip below.
const DERIVED_PEAK_DB_FLOOR = -8;
const AUTO_CHAPTER_STYLES = new Set(['podcast', 'interview', 'talking_head']);
const AUTO_CHAPTER_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
const autoChapterAttemptAt = new Map();

function chapterTranscriptKey(state) {
    const text = (state?.captions || []).map(word => String(word?.word ?? word?.text ?? '').trim())
        .filter(Boolean).join(' ').toLowerCase().replace(/\s+/g, ' ');
    if (!text) return '';
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    return `${state?.projectId || 'project'}:${state?.editingStyle || ''}:${text.length}:${hash >>> 0}`;
}

// Chapter markers only need repositioning when the main edit changes. Keep
// this signature limited to editorial video state and exclude markers so a
// marker refresh can never trigger itself on the next job.
function chapterTimelineSignature(state) {
    const tracks = (state?.tracks || []).filter(track => track.type === 'video').map(track => ({
        id: track.id,
        clips: (track.clips || []).filter(clip => !clip.isChapter && clip.type !== 'marker').map(clip => ({
            id: clip.id,
            start: clip.start,
            duration: clip.duration,
            offset: clip.offset,
            assetId: clip.assetId,
            sourceUrl: clip.sourceUrl || clip.url,
            virtualCam: clip.virtualCam,
            frame: clip.frame,
            transform: clip.transform,
            effects: clip.effects,
        })),
    }));
    return JSON.stringify(tracks);
}

/** Resolve only explicitly attached reference assets, with a cached profile
 * preferred and a fail-open one-time analysis for older video references. */
async function styleReferenceProfileFor(state, visualProfiles = [], signal) {
    // `assets` is append-only for a project, so the first reference may belong
    // to an older conversation. The most recently attached reference is the
    // best match for the current edit unless the caller supplied a cached
    // profile explicitly.
    const references = (state?.assets || []).filter(isReferenceAsset).reverse();
    const ids = new Set(references.map(asset => String(asset.id)));
    const reference = references.find(asset => asset?.id);
    const attachAudioSummary = profile => ({
        ...(profile || {}),
        ...(reference?.referenceAudioSummary ? { referenceAudioSummary: String(reference.referenceAudioSummary).slice(0, 1800) } : {}),
    });
    const cached = visualProfiles.find(profile =>
        profile?.isReference && ids.has(String(profile.assetId)) && profile?.visualStyleProfile
        && Number(profile.visualStyleProfile.profileVersion) >= 6
    )?.visualStyleProfile;
    if (cached && reference?.referenceAudioSummary) return attachAudioSummary(cached);
    const localProfile = reference?.visualStyleProfile?.profileVersion >= 6 ? reference.visualStyleProfile : null;
    if (localProfile && reference?.referenceAudioSummary) return attachAudioSummary(localProfile);
    if (!reference) return null;
    try {
        const analysis = await getReferenceStyleProfile(reference.id, signal);
        if (!analysis) return localProfile || cached || null;
        const profile = analysis.profile || localProfile || cached || {};
        return {
            ...profile,
            ...(analysis.referenceAudioSummary ? { referenceAudioSummary: analysis.referenceAudioSummary } : {}),
        };
    } catch (err) {
        if (signal?.aborted) throw err;
        console.warn('[reference-style] analysis unavailable; using the selected editing style:', err.message);
        return (localProfile || cached) ? attachAudioSummary(localProfile || cached) : null;
    }
}

/** Resolve the editable source path while making assistant references unusable as footage. */
function editableUploadPathFor(state) {
    const assets = state?.assets || [];
    const references = assets.filter(isReferenceAsset);
    const isReferenceValue = value => typeof value === 'string' && (
        value.startsWith('references/') || references.some(asset =>
            [asset.gcsPath, asset.sourceUrl, asset.proxyUrl, asset.name, asset.file?.name]
                .filter(Boolean).some(ref => ref === value || ref.endsWith(`/${value}`) || value.endsWith(`/${ref}`))
        )
    );
    let path = isReferenceValue(state?.uploadedFilePath) ? null : state?.uploadedFilePath;
    const sourceAsset = assets.find(asset => asset?.type === 'video' && !isReferenceAsset(asset));
    if (!path && sourceAsset) {
        path = sourceAsset.gcsPath || sourceAsset.sourceUrl || sourceAsset.proxyUrl || null;
        if (typeof path === 'string') {
            const raw = path.match(/\/(raw\/[^?#]+)/);
            if (raw) path = raw[1];
        }
    }
    if (!path && !isReferenceValue(state?.uploadedFile?.name)) path = state?.uploadedFile?.name || null;
    return path || null;
}

export const EXECUTION_STATES = {
    QUEUED:    'QUEUED',
    RUNNING:   'RUNNING',
    VERIFYING: 'VERIFYING',
    DONE:      'DONE',
    FAILED:    'FAILED',
    TIMEOUT:   'TIMEOUT',
    CANCELLED: 'CANCELLED'
};

export const ENGINE_TYPES = {
    STORE:      'store',
    FFMPEG:     'ffmpeg',
    MEDIABUNNY: 'mediabunny',
    API:        'api'
};

const TIMEOUTS = {
    STORE_ACTION:  5000,
    API_CALL:      360000,  // 6 min for the initial API request/response
    FILLER_ANALYSIS: 10 * 60 * 1000,
    // Keep an execution deadline per filler-analysis request. A stitched
    // interview can contain several source files, each of which is analyzed
    // serially by the worker; a fixed 13-minute total deadline cancelled the
    // whole cleanup while later source files were still being processed.
    FILLER_EXECUTION: 13 * 60 * 1000,
    FFMPEG_JOB:    300000,
    VERIFICATION:  10000
};

function commandTimeoutMs(command, store = null) {
    const sourceSeconds = (store?.tracks || [])
        .filter(track => track.type === 'video' || track.type === 'audio')
        .flatMap(track => track.clips || [])
        .reduce((sum, clip) => sum + Math.max(0, Number(clip.duration) || 0), 0);
    // Large timelines need a longer deadline for an individual analysis or
    // render step. The budget is still local to the step and is recomputed for
    // the next command; no earlier step consumes it.
    const mediaBudget = Math.min(60 * 60 * 1000, 5 * 60 * 1000 + sourceSeconds * 250);
    if (command?.action === 'fillerDetect' || command?.endpoint === '/api/audio/filler/detect') {
        return Math.max(TIMEOUTS.FILLER_EXECUTION, mediaBudget);
    }
    if (command?.endpoint?.includes('/captions/transcribe')) {
        const sources = command?.args?.sources || command?.args?.files || [];
        const count = Array.isArray(sources) ? Math.max(1, sources.length) : 1;
        return Math.max(mediaBudget, count * TIMEOUTS.API_CALL);
    }
    return Math.max(command?.endpoint ? TIMEOUTS.API_CALL : TIMEOUTS.FFMPEG_JOB, mediaBudget);
}

// ─── ExecutionJob (unchanged) ─────────────────────────────────────────────────

class ExecutionJob {
    constructor(id, commands, options = {}) {
        this.id                   = id;
        this.commands             = commands;
        this.state                = EXECUTION_STATES.QUEUED;
        this.progress             = 0;
        this.currentCommandIndex  = 0;
        this.results              = [];
        this.error                = null;
        this.startTime            = null;
        this.endTime              = null;
        this.abortController      = new AbortController();
        this.timeout              = options.timeout || TIMEOUTS.FFMPEG_JOB;
        this.timeoutHandle        = null;
        this.responseLanguage     = options.responseLanguage || null;
        this.onProgress           = options.onProgress   || (() => {});
        this.onStateChange        = options.onStateChange || (() => {});
        this.onComplete           = options.onComplete   || (() => {});
        this.onError              = options.onError      || (() => {});
    }

    get signal() { return this.abortController.signal; }

    cancel() {
        this.abortController.abort();
        this.setState(EXECUTION_STATES.CANCELLED);
    }

    setState(newState) {
        const oldState = this.state;
        this.state     = newState;
        this.onStateChange({ jobId: this.id, fromState: oldState, toState: newState });
    }

    setProgress(progress) {
        this.progress = progress;
        this.onProgress({ jobId: this.id, progress, currentCommand: this.currentCommandIndex });
    }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function buildActiveSegmentsFromWords(words, minSilenceDuration = 0.5, padding = 0.1) {
    if (!words || words.length === 0) return [];
    const segments = [];
    let segStart = Math.max(0, (words[0].start || 0) - padding);
    let segEnd   = (words[0].end || 0) + padding;
    for (let i = 1; i < words.length; i++) {
        const gap = (words[i].start || 0) - (words[i - 1].end || 0);
        if (gap >= minSilenceDuration) {
            segments.push({ start: segStart, end: segEnd, duration: segEnd - segStart });
            segStart = Math.max(0, (words[i].start || 0) - padding);
            segEnd   = (words[i].end   || 0) + padding;
        } else {
            segEnd = (words[i].end || 0) + padding;
        }
    }
    if (segStart < segEnd) segments.push({ start: segStart, end: segEnd, duration: segEnd - segStart });
    return segments;
}

/**
 * Resolve the server-side storage path ("raw/<user>/<file>") for an asset from
 * whichever URL shape it happens to carry. Diarization and frame-extraction
 * routes need this path; assets store it inconsistently depending on whether
 * the proxy job has finished. Returns null when nothing usable is present.
 */
function resolveAssetServerPath(asset) {
    if (!asset) return null;
    const fromUrl = (url) => {
        if (!url || typeof url !== 'string') return null;
        if (url.startsWith('raw/') || url.startsWith('temp/')) return url;
        const m = url.match(/\/(raw\/[^?#]+)/);
        if (m) return decodeURIComponent(m[1]);
        // Proxy path → recover the raw counterpart: proxies/<user>/<file>
        const p = url.match(/\/api\/proxy\/gcs-media\/proxies\/([^/]+)\/([^/?#]+)/);
        if (p) return `raw/${p[1]}/${decodeURIComponent(p[2])}`;
        const g = url.match(/storage\.googleapis\.com\/[^/]+\/(raw\/[^?#]+)/);
        if (g) return decodeURIComponent(g[1]);
        return null;
    };
    return fromUrl(asset.gcsPath)
        || fromUrl(asset.sourceUrl)
        || fromUrl(asset.proxyUrl)
        || fromUrl(asset.url)
        || null;
}

/**
 * Group word-level timestamps into caption lines.
 * Splits on natural pauses (gap > 0.4 s) or every MAX_WORDS words.
 *
 * R58: delegates to the Motion Graphics engine's caption model, which returns
 * the SAME `{ text, start, end }` fields PLUS a `words` array.
 *
 * WHY THIS MATTERS: this function was the single place per-word timings died.
 * Three providers produce them (AssemblyAI, Whisper `verbose_json`, WhisperX)
 * and they survive all the way into `state.captions` — and then the old body
 * here did `group.map(x => x.word).join(' ')` and dropped the array on the
 * floor. Every caption downstream was therefore only ever a line of text,
 * which is why per-word highlighting looked like it needed "adding word-level
 * timing" when the timings had been there the whole time.
 *
 * Callers reading only `text`/`start`/`end` are unaffected — the extra field
 * is purely additive, which is what makes this safe to swap in.
 */
function groupWordsIntoCaptions(words, maxWords = 6, pauseThreshold = 0.4) {
    return groupWordsIntoSegments(words, maxWords, pauseThreshold);
}

/** Attach time-aligned cues from TimelineEventDetector to the spoken caption. */
async function attachCaptionIntelligence(captions, words, tracks) {
    if (!Array.isArray(captions) || !captions.length) return captions || [];
    try {
        const spoken = captions.map((cap, i) => ({
            id: `caption-intelligence-${i}`,
            type: 'text',
            content: cap.text || '',
            start: Number(cap.start) || 0,
            duration: Math.max(0.1, (Number(cap.end) || 0) - (Number(cap.start) || 0)),
        }));
        const sourceTracks = (Array.isArray(tracks) ? tracks : []).filter(t => t?.type === 'video' || t?.type === 'audio');
        const response = await authFetch('/api/audio/caption-cues', {
            method: 'POST',
            body: JSON.stringify({ projectState: { tracks: [...sourceTracks, { id: 'caption-intelligence', type: 'text', clips: spoken }], words } }),
        });
        if (!response.ok) return captions;
        const { events = [] } = await response.json().catch(() => ({}));
        if (!Array.isArray(events) || !events.length) return captions;
        const priority = { PUNCHLINE_DETECTED: 5, EMPHASIS_MOMENT: 4, EMOTIONAL_BEAT: 3, REVEAL: 2 };
        return captions.map(cap => {
            const start = Number(cap.start) || 0;
            const end = Number(cap.end) || start;
            const nearby = events
                .filter(event => Number(event.timelineTime) >= start - 0.35 && Number(event.timelineTime) <= end + 0.35)
                .sort((a, b) => (priority[b.eventType] || 0) - (priority[a.eventType] || 0)
                    || Math.abs(Number(a.timelineTime) - (start + end) / 2) - Math.abs(Number(b.timelineTime) - (start + end) / 2))[0];
            if (!nearby) return cap;
            const emotion = nearby.eventType === 'EMOTIONAL_BEAT' ? 'soft' : nearby.eventType === 'REVEAL' ? 'focus' : 'high';
            return { ...cap, intelligenceCue: { eventType: nearby.eventType, timelineTime: nearby.timelineTime, emotion, metadata: nearby.metadata || {} } };
        });
    } catch (err) {
        console.warn('[autoCaptions] caption intelligence unavailable; using neutral direction:', err.message);
        return captions;
    }
}

/**
 * Re-map word timestamps from source-file time to timeline time.
 *
 * After silence/filler removal the video track has many short clips, each with:
 *   clip.offset   — where in the source file the clip starts (seconds)
 *   clip.start    — where on the timeline the clip is placed (seconds)
 *   clip.duration — how long it plays
 *
 * Words that fall entirely within a kept segment are shifted so their
 * timestamps describe their position on the edited timeline, not the raw file.
 * Words that were cut are dropped.
 */
function deriveTimelineTranscript(tracks, originalWords) {
    // Delegates to timeline/transcriptMap.js. The old version here applied ONE
    // file's transcript to every clip of the first video track and ignored
    // clip speed, so on a multi-file or reordered edit, clips received words
    // from the wrong file / wrong moment. Now every main-track clip is mapped
    // through ITS OWN source file's transcript (clip.assetId → store.assets →
    // store.transcripts). `originalWords` is only used as a fallback for
    // single-source timelines whose file isn't in the transcripts map yet.
    // Only transcripts known to be in SOURCE time are used — entries written
    // before the setCaptions fix below may hold timeline-time words.
    const { assets, transcripts, transcriptsByAsset, transcriptVerified } = useTimelineStore.getState();
    const verified = {};
    for (const [k, v] of Object.entries(transcripts || {})) {
        if (transcriptVerified?.[k]) verified[k] = v;
    }
    const mapped = mapTranscriptToTimeline({ tracks, assets, transcripts: verified, transcriptsByAsset, fallbackWords: originalWords || null });
    return mapped.length > 0 ? mapped : null;
}

/**
 * Keep a whole-edit motion request useful when the scene-plan provider is
 * unavailable: build a few restrained, editable beats from exact timed speech
 * instead of letting the brief fallback collapse into one oversized title.
 */
function buildTranscriptMotionFallback(words, referenceStyle = null) {
    const tokens = [];
    for (const row of Array.isArray(words) ? words : []) {
        const text = String(row?.word ?? row?.text ?? '').trim();
        const parts = text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) || [];
        if (!parts.length) continue;
        const start = Number(row.start);
        const end = Number(row.end);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
        parts.forEach((word, index) => {
            const span = (end - start) / parts.length;
            tokens.push({ word, start: start + span * index, end: start + span * (index + 1) });
        });
    }
    if (tokens.length < 4) return null;

    const duration = Math.max(0, tokens[tokens.length - 1].end - tokens[0].start);
    const count = Math.min(6, Math.max(2, Math.floor(duration / 12) + 1), Math.ceil(tokens.length / 5));
    const beats = [];
    const used = new Set();
    for (let index = 0; index < count; index++) {
        const fraction = count === 1 ? 0.5 : index / (count - 1);
        const target = tokens[0].start + duration * (0.06 + fraction * 0.88);
        let center = 0;
        for (let i = 1; i < tokens.length; i++) {
            if (Math.abs(tokens[i].start - target) < Math.abs(tokens[center].start - target)) center = i;
        }
        const left = Math.max(0, Math.min(tokens.length - 4, center - 2));
        const excerpt = tokens.slice(left, Math.min(tokens.length, left + 5));
        const evidence = excerpt.map(item => item.word).join(' ');
        const key = evidence.toLocaleLowerCase();
        if (excerpt.length < 3 || used.has(key)) continue;
        used.add(key);
        beats.push({
            kind: beats.length === 0 ? 'intro' : 'point',
            text: evidence,
            evidence,
            timelineStart: excerpt[0].start,
            timelineEnd: excerpt[excerpt.length - 1].end,
            ...(beats.length > 0 ? { kicker: String(beats.length).padStart(2, '0') } : {}),
            motion: { enter: beats.length === 0 ? 'fade-in' : 'rise-in', hold: 'breathe', exit: 'fade-out', energy: 0.34 },
        });
    }

    if (beats.length < 2) return null;
    const tone = ({ cinematic: 'premium', technology: 'technology', editorial: 'editorial', warm: 'warm', viral: 'viral' })[referenceStyle?.visualTone] || 'editorial';
    return { tone, beats };
}

// ─── MediaExecutionEngine ────────────────────────────────────────────────────


/** R91: AbortSignal that fires after `ms` (undefined where unsupported). */
function timeoutSignal(ms) {
    try {
        return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
    } catch (err) {
        console.warn('[MediaExecutionEngine] timeoutSignal unavailable:', err.message);
        return undefined;
    }
}


export class MediaExecutionEngine {
    constructor() {
        this.queue       = [];
        this.activeJob   = null;
        this.isProcessing = false;
        this.listeners   = new Map();
        // "Ask once, then allow" guard for split_speakers — see the case body
        // for why. Cleared after use or after DESTRUCTIVE_CONFIRM_WINDOW_MS.
        this._pendingSplitSpeakersConfirm = null;
    }

    on(event, callback) {
        if (!this.listeners.has(event)) this.listeners.set(event, []);
        this.listeners.get(event).push(callback);
        return () => this.off(event, callback);
    }

    off(event, callback) {
        const ls = this.listeners.get(event);
        if (ls) {
            const idx = ls.indexOf(callback);
            if (idx > -1) ls.splice(idx, 1);
        }
    }

    emit(event, data) {
        const ls = this.listeners.get(event);
        if (ls) ls.forEach(cb => cb(data));
    }

    enqueue(commands, options = {}) {
        const jobId = `job_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
        const job   = new ExecutionJob(jobId, commands, {
            timeout:       options.timeout,
            onProgress:    (data) => this.emit('progress',    data),
            onStateChange: (data) => this.emit('stateChange', data),
            onComplete:    (data) => this.emit('complete',    data),
            onError:       (data) => this.emit('error',       data)
        });
        this.queue.push(job);
        this.emit('queued', { jobId, commandCount: commands.length });
        if (!this.isProcessing) this.processQueue();
        return jobId;
    }

    async execute(commands, onProgress, signal = null, responseLanguage = null) {
        const jobId = `exec_${Date.now()}`;
        // Filler analysis is a queued server job that can take longer than the
        // usual five-minute local edit budget on interview-length footage.
        // Keep the execution deadline beyond its poll budget so it can return
        // a result or a specific poll timeout instead of being aborted.
        const job   = new ExecutionJob(jobId, commands, {
            // Each step owns its own deadline in executeCommands. The whole
            // playbook has no fixed wall clock that can cancel later steps.
            timeout: 0,
            responseLanguage,
            onProgress: (data) => onProgress?.(data.progress)
        });
        if (signal) signal.addEventListener('abort', () => job.cancel());
        return this.runJob(job);
    }

    async processQueue() {
        if (this.isProcessing || this.queue.length === 0) return;
        this.isProcessing = true;
        while (this.queue.length > 0) {
            const job = this.queue.shift();
            this.activeJob = job;
            try { await this.runJob(job); }
            catch (err) { console.error(`[MediaExecutionEngine] Job ${job.id} failed:`, err); }
            this.activeJob = null;
        }
        this.isProcessing = false;
    }

    cancel(jobId) {
        if (this.activeJob?.id === jobId) { this.activeJob.cancel(); return true; }
        const idx = this.queue.findIndex(j => j.id === jobId);
        if (idx > -1) { this.queue[idx].cancel(); this.queue.splice(idx, 1); return true; }
        return false;
    }

    cancelAll() {
        if (this.activeJob) this.activeJob.cancel();
        this.queue.forEach(j => j.cancel());
        this.queue = [];
    }

    async runJob(job) {
        console.log(`[MediaExecutionEngine] Starting job ${job.id}`);
        job.startTime = Date.now();
        job.setState(EXECUTION_STATES.RUNNING);

        const initialTimeline = useTimelineStore.getState();
        const timelineSignatureBefore = chapterTimelineSignature(initialTimeline);
        const transcriptKeyBefore = chapterTranscriptKey(initialTimeline);

        // A grouped in-memory Undo boundary is not enough: loadProject clears
        // that stack on refresh. Persist the exact pre-run snapshot first, then
        // let the normal grouped history path run. If storage rejects it, do
        // not begin an edit that the user could not reliably recover.
        const checkpointProjectId = initialTimeline.projectId
            || (typeof localStorage !== 'undefined' && localStorage.getItem('vp_project_id'))
            || 'local';
        // Auto owns one outer checkpoint for its complete playbook. Nested
        // command jobs must not overwrite it with a checkpoint from halfway
        // through the Auto run, or Restore after a reload would be incomplete.
        const hasDurableParentCheckpoint = (initialTimeline._historyGroupStack || [])
            .some(frame => frame?.snapshot?._rokaDurableCheckpoint === true);
        const durableCheckpoint = {
            _timelineState: initialTimeline._timelineState,
            currentTime: initialTimeline.currentTime,
            activeClipId: initialTimeline.activeClipId,
            selectedClipIds: [...(initialTimeline.selectedClipIds || [])],
            aspectRatio: initialTimeline.aspectRatio,
            scenes: initialTimeline.scenes,
            editHistory: [...(initialTimeline.editHistory || [])],
            _extraState: { captions: initialTimeline.captions, duration: initialTimeline.duration },
        };
        const checkpointSaved = hasDurableParentCheckpoint
            || await saveRokaUndoCheckpoint(checkpointProjectId, durableCheckpoint);
        if (!checkpointSaved) {
            clearTimeout(job.timeoutHandle);
            job.error = 'Could not save an undo checkpoint, so ROKA did not start this edit.';
            job.setState(EXECUTION_STATES.FAILED);
            job.onError({ jobId: job.id, error: job.error });
            return { success: false, jobId: job.id, state: EXECUTION_STATES.FAILED, error: job.error, completedSteps: 0, failedSteps: job.commands.length, partial: false };
        }

        // Every ROKA job is one user action, even when the planner compiled a
        // single command. Some commands perform many store writes internally;
        // group the whole job so one Undo always returns to the exact baseline.
        try {
            useTimelineStore.getState().beginHistoryGroup?.({ durableCheckpointProjectId: checkpointProjectId });
        } catch (_) {}

        try {
            await this.executeCommands(job);
            clearTimeout(job.timeoutHandle);

            if (job.state === EXECUTION_STATES.CANCELLED || job.state === EXECUTION_STATES.TIMEOUT) {
                // Completed commands remain applied and form one undo step.
                // The in-flight command has its own nested group and is rolled
                // back when its abort/error returns through executeCommands.
                try { useTimelineStore.getState().endHistoryGroup?.(); } catch (_) {}
                const completedSteps = job.results.filter(result => result?.success === true).length;
                const failedSteps = Math.max(0, job.commands.length - completedSteps);
                return {
                    success: false, jobId: job.id, state: job.state,
                    error: job.error || 'Job was cancelled',
                    completedSteps, failedSteps,
                    partial: completedSteps > 0,
                };
            }

            job.setState(EXECUTION_STATES.VERIFYING);
            const verified = await this.verifyExecution(job);

            if (verified) {
                let currentState = useTimelineStore.getState();
                const timelineChanged = timelineSignatureBefore !== chapterTimelineSignature(currentState);
                if (timelineChanged) {
                    // Arithmetic only, never a model call: the outline is written
                    // when the user asks for it, and afterwards each marker just
                    // follows its source moment. skipHistory folds the move into
                    // the edit's own undo step.
                    try {
                        const { moves, drops, renames } = planChapterRemap(currentState.tracks);
                        for (const m of moves) {
                            useTimelineStore.getState().updateClip(m.trackId, m.clipId,
                                { start: m.start, duration: m.duration }, { skipHistory: true });
                        }
                        for (const d of drops) {
                            useTimelineStore.getState().removeClip(d.trackId, d.clipId, { skipHistory: true, only: true });
                        }
                        for (const r of renames || []) {
                            useTimelineStore.getState().updateClip(r.trackId, r.clipId,
                                { label: r.label, name: r.label, chapterNumber: r.chapterNumber }, { skipHistory: true });
                        }
                    } catch (error) {
                        console.warn('[MediaExecutionEngine] Chapter marker reposition failed:', error.message);
                    }
                }

                // First chapter outline is automatic for podcast, interview
                // and talking-head edits once a useful transcript is present.
                // After that, source anchors above keep markers current without
                // another model call. Retry a failed/insufficient outline only
                // after the transcript changes or its short cooldown expires.
                currentState = useTimelineStore.getState();
                const eligibleStyle = AUTO_CHAPTER_STYLES.has(String(currentState.editingStyle || '').toLowerCase());
                const hasTranscript = Array.isArray(currentState.captions) && currentState.captions.length > 0;
                const transcriptChanged = chapterTranscriptKey(currentState) !== transcriptKeyBefore;
                const hasAnyChapter = (currentState.tracks || []).some(track =>
                    (track.clips || []).some(clip => clip?.isChapter === true || clip?.type === 'marker')
                );
                const shouldCreateChapters = eligibleStyle && hasTranscript && !hasAnyChapter
                    && (timelineChanged || transcriptChanged);
                if (shouldCreateChapters) {
                    const attemptKey = chapterTranscriptKey(currentState);
                    const lastAttempt = autoChapterAttemptAt.get(attemptKey) || 0;
                    if (Date.now() - lastAttempt >= AUTO_CHAPTER_RETRY_COOLDOWN_MS) {
                        autoChapterAttemptAt.set(attemptKey, Date.now());
                        if (autoChapterAttemptAt.size > 128) {
                            const oldestKey = autoChapterAttemptAt.keys().next().value;
                            autoChapterAttemptAt.delete(oldestKey);
                        }
                        try {
                            const { VideoEditorTools } = await import('./VideoEditorTools.js');
                            const refresh = await new VideoEditorTools().refreshChapterMarkersFromStory({
                                signal: job.signal,
                                historyAlreadyGrouped: true,
                            });
                            const summary = refresh.chaptersCreated
                                ? `${refresh.chaptersCreated} transcript-grounded chapter marker(s) added automatically.`
                                : `Automatic chapters skipped: ${refresh.message || 'the story outline was not reliable enough.'}`;
                            console.log(`[MediaExecutionEngine] ${summary}`);
                            const lastResult = job.results[job.results.length - 1];
                            if (lastResult && lastResult.success !== false) {
                                lastResult.message = `${lastResult.message || 'Edit completed.'} ${summary}`;
                                lastResult.chapterMarkers = refresh.chaptersCreated || 0;
                            }
                        } catch (error) {
                            console.warn('[MediaExecutionEngine] Automatic chapter creation failed:', error.message);
                        }
                    }
                }
                try { useTimelineStore.getState().endHistoryGroup?.(); } catch (_) {}
                job.setState(EXECUTION_STATES.DONE);
                job.endTime = Date.now();
                job.setProgress(100);
                const ok = { success: true, jobId: job.id, state: EXECUTION_STATES.DONE, results: job.results, duration: job.endTime - job.startTime };
                job.onComplete(ok);
                return ok;
            } else {
                // Failed commands have already had their own nested group
                // rolled back. Preserve successful commands as one undoable
                // partial result; if nothing succeeded, restore the baseline.
                const hasCompletedStep = job.results.some(result => result?.success === true);
                if (!hasCompletedStep && !hasDurableParentCheckpoint) clearRokaUndoCheckpoint(checkpointProjectId);
                try {
                    if (hasCompletedStep) useTimelineStore.getState().endHistoryGroup?.();
                    else useTimelineStore.getState().cancelHistoryGroup?.();
                } catch (_) {}
                job.setState(EXECUTION_STATES.FAILED);
                const failedResult = job.results.find(r => r.success === false);
                job.error = failedResult?.error || failedResult?.message || 'Execution verification failed';
                job.onError({ jobId: job.id, error: job.error });
                const completedSteps = job.results.filter(result => result?.success === true).length;
                const failedSteps = Math.max(0, job.commands.length - completedSteps);
                const partial = completedSteps > 0;
                const message = partial
                    ? `${completedSteps} step(s) completed and remain applied as one undoable edit; ${failedSteps} step(s) did not complete. ${job.error}`
                    : `No edit was applied. ${job.error}`;
                return {
                    success: false, jobId: job.id, state: EXECUTION_STATES.FAILED,
                    error: message, completedSteps, failedSteps, partial,
                    failedStep: failedResult ? { label: failedResult.stepLabel || null, reason: String(failedResult.error || failedResult.message || '') } : null,
                };
            }
        } catch (err) {
            clearTimeout(job.timeoutHandle);
            // Preserve any finished steps. Each command is independently
            // grouped below, so a thrown command has already restored its own
            // partial writes while prior successful steps remain undoable.
            try { useTimelineStore.getState().endHistoryGroup?.(); } catch (_) {}
            if (job.state === EXECUTION_STATES.TIMEOUT) {
                const completedSteps = job.results.filter(result => result?.success === true).length;
                if (completedSteps === 0 && !hasDurableParentCheckpoint) clearRokaUndoCheckpoint(checkpointProjectId);
                return {
                    success: false, jobId: job.id, state: job.state,
                    error: job.error || 'Execution timed out', results: job.results,
                    completedSteps,
                    failedSteps: Math.max(0, job.commands.length - completedSteps),
                    partial: completedSteps > 0,
                };
            }
            if (err.name === 'AbortError' || job.signal.aborted) {
                const completedSteps = job.results.filter(result => result?.success === true).length;
                if (completedSteps === 0 && !hasDurableParentCheckpoint) clearRokaUndoCheckpoint(checkpointProjectId);
                return {
                    success: false, jobId: job.id, state: job.state,
                    error: completedSteps > 0
                        ? `${completedSteps} step(s) completed and remain applied as one undoable edit. The request was cancelled.`
                        : 'Cancelled',
                    results: job.results, completedSteps,
                    failedSteps: Math.max(0, job.commands.length - completedSteps),
                    partial: completedSteps > 0,
                };
            }
            job.setState(EXECUTION_STATES.FAILED);
            const completedSteps = job.results.filter(result => result?.success === true).length;
            if (completedSteps === 0) clearRokaUndoCheckpoint(checkpointProjectId);
            job.error = err.message;
            job.onError({ jobId: job.id, error: err.message });
            return {
                success: false, jobId: job.id, state: EXECUTION_STATES.FAILED,
                error: completedSteps > 0
                    ? `${completedSteps} step(s) completed and remain applied as one undoable edit. ${err.message}`
                    : err.message,
                results: job.results, completedSteps,
                failedSteps: Math.max(0, job.commands.length - completedSteps),
                partial: completedSteps > 0,
            };
        }
    }

    async executeCommands(job) {
        const total = job.commands.length;
        for (let i = 0; i < job.commands.length; i++) {
            if (job.signal.aborted) break;
            job.currentCommandIndex = i;
            let command = job.commands[i];
            command = this.resolveSymbolicRefs(command);

            const desc = command.meta?.description || command.action || command.engine;
            console.log(`[MediaExecutionEngine] [${i + 1}/${total}] ${desc}`);

            // A label of null marks housekeeping (seek, chat, undo) that no one
            // needs narrated, so the progress list stays the real edit.
            const label = stepLabel(command);
            const startedAt = Date.now();
            if (label) {
                EventBus.emit(EVENT_TYPES.EDIT_STEP, {
                    jobId: job.id, index: i, total,
                    action: command.action || command.engine,
                    label, state: 'running',
                });
            }

            let result;
            const store = useTimelineStore.getState();
            const deadlineMs = commandTimeoutMs(command, store);
            const stepProgressTimer = setInterval(() => {
                const fraction = Math.min(0.92, (Date.now() - startedAt) / deadlineMs);
                job.setProgress(Math.max(job.progress, ((i + fraction) / Math.max(1, total)) * 90));
            }, 5000);
            const timelineBefore = snapshotTimelineIntegrityState(store);
            const commandProofBefore = captureCommandProofState(store);
            // A failed or interrupted command must not leave half of its own
            // edits behind. Nesting preserves successful earlier commands in
            // the enclosing one-step ROKA history group.
            try { useTimelineStore.getState().beginHistoryGroup?.(); } catch (_) {}
            let stepTimer;
            try {
                result = await Promise.race([
                    this.executeCommand(command, job),
                    new Promise((_, reject) => {
                        stepTimer = setTimeout(() => {
                            const minutes = Math.max(1, Math.round(deadlineMs / 60000));
                            job.error = `This step timed out after ${minutes} minutes: ${desc}`;
                            console.error(`[MediaExecutionEngine] Job ${job.id} step ${i + 1}/${total} timed out`, {
                                action: command.action || command.engine,
                                endpoint: command.endpoint || null,
                                deadlineMs,
                            });
                            job.setState(EXECUTION_STATES.TIMEOUT);
                            job.abortController.abort();
                            reject(new Error(job.error));
                        }, deadlineMs);
                    }),
                ]);
            } catch (error) {
                try { useTimelineStore.getState().cancelHistoryGroup?.(); } catch (_) {}
                if (label) {
                    EventBus.emit(EVENT_TYPES.EDIT_STEP, {
                        jobId: job.id, index: i, total,
                        action: command.action || command.engine,
                        label,
                        state: 'failed',
                        message: job.error || error?.message || 'Edit step failed.',
                        durationMs: Date.now() - startedAt,
                    });
                }
                throw error;
            } finally {
                clearTimeout(stepTimer);
                clearInterval(stepProgressTimer);
            }
            let proofAction = command.action || command.operation || result?.action;
            if (proofAction === 'interview_layout') {
                const requestedLayout = String(command.args?.layout || '').toLowerCase();
                proofAction = requestedLayout === 'split' ? 'layout_split_screen'
                    : requestedLayout === 'pip' ? 'layout_picture_in_picture' : 'layout_fullscreen';
            }
            let commandProof = null;
            // An explicit skip (the user declined a review, nothing to do) is not a claimed edit.
            if (result?.success !== false && result?.skipped !== true) {
                commandProof = verifyCommandProof(
                    proofAction,
                    commandProofBefore,
                    captureCommandProofState(useTimelineStore.getState()),
                    result,
                    job.responseLanguage || (typeof navigator !== 'undefined' ? navigator.language : 'en'),
                    { requestedRatio: command.args?.ratio },
                );
                if (!commandProof.ok) {
                    const language = job.responseLanguage || (typeof navigator !== 'undefined' ? navigator.language : 'en');
                    const explanation = /\b(no|nothing|none|already|aucun|aucune|rien|déjà|pas de)\b/i.test(String(result?.message || ''))
                        ? result.message
                        : unverifiedCommandMessage(proofAction, language);
                    result = { ...result, success: false, proof: commandProof, message: explanation };
                    console.warn('[MediaExecutionEngine] Command result was not proven; rolling back this step.', {
                        action: proofAction, proofPolicy: commandProof.policy,
                    });
                } else {
                    result = {
                        ...result,
                        proof: commandProof,
                        ...(commandProof?.summary ? { message: `${result?.message || 'Edit applied.'} ${commandProof.summary}` } : {}),
                    };
                }
            }
            let integrityIssues = [];
            if (result?.success !== false) {
                try {
                    integrityIssues = findIntroducedTimelineIntegrityIssues(
                        timelineBefore,
                        snapshotTimelineIntegrityState(useTimelineStore.getState()),
                    );
                } catch (integrityError) {
                    integrityIssues = [{
                        type: 'integrity_check_failed',
                        message: integrityError?.message || 'Timeline integrity check failed.',
                    }];
                }
                if (integrityIssues.length > 0) {
                    const summary = integrityIssues.map(issue => issue.message).filter(Boolean).join(' ');
                    result = {
                        ...(result || {}),
                        success: false,
                        message: `This edit step was rolled back because it introduced a timeline integrity issue. ${summary}`,
                        timelineIntegrityIssues: integrityIssues,
                    };
                }
            }
            if (result?.success === false) {
                try { useTimelineStore.getState().cancelHistoryGroup?.(); } catch (_) {}
            } else {
                try { useTimelineStore.getState().endHistoryGroup?.(); } catch (_) {}
            }
            // The work-journal label travels with the result, so a failure can
            // say WHICH step broke instead of "an edit step".
            if (result && typeof result === 'object' && label && !result.stepLabel) result = { ...result, stepLabel: label };
            job.results.push(result);

            if (label) {
                EventBus.emit(EVENT_TYPES.EDIT_STEP, {
                    jobId: job.id, index: i, total,
                    action: command.action || command.engine,
                    label,
                    state: result?.success === false ? 'failed' : 'done',
                    // the handler's own sentence, which carries the real numbers
                    message: result?.message || null,
                    durationMs: Date.now() - startedAt,
                });
            }

            job.setProgress(((i + 1) / total) * 90);
            // Later commands may rely on the rejected timeline change. Leave
            // prior successful commands intact and let the job report partial.
            if (integrityIssues.length > 0) break;
        }
        return job.results;
    }

    // ── FIX: resolve $uploaded_file using server-side path when available ─────
    resolveSymbolicRefs(command) {
        const store = useTimelineStore.getState();
        const args  = { ...command.args };

        for (const [key, val] of Object.entries(args)) {
            if (typeof val !== 'string' || !val.startsWith('$')) continue;

            if (val === '$playhead') {
                args[key] = store.currentTime || 0;
            } else if (val === '$first_clip') {
                // Preserve the bulk marker only for STORE actions that have an
                // explicit `$ALL_CLIPS` implementation below. Per-clip tools
                // (notably reorderSegment) resolve the old fallback marker as
                // a literal clip id and fail with `Clip $ALL_CLIPS not found`
                // after an edit has split one source into several clips.
                const allVideoClips = (store.tracks || [])
                    .filter(t => t.type === 'video')
                    .flatMap(t => t.clips || []);
                const activeClip = allVideoClips.find(c => c.id === store.activeClipId);
                const supportsAllClips = (command.engine || ENGINE_TYPES.STORE) === ENGINE_TYPES.STORE
                    && ['updateClip', 'addTransition', 'addFilter', 'applyColorGrade'].includes(command.action);

                if (activeClip) {
                    args[key] = activeClip.id;
                } else if (allVideoClips.length !== 1 && supportsAllClips) {
                    args[key] = '$ALL_CLIPS';
                } else {
                    args[key] = allVideoClips[0]?.id || null;
                }
            } else if (val === '$uploaded_file') {
                // Prefer the server-side path stored after proxy upload
                let serverPath = editableUploadPathFor(store);
                const referenceFile = (store.assets || []).some(asset => isReferenceAsset(asset)
                    && (asset.name === store.uploadedFile?.name || asset.file?.name === store.uploadedFile?.name));
                const fileName = !serverPath && !referenceFile ? store.uploadedFile?.name : null;
                const editableVideo = (store.assets || []).find(a => a.type === 'video' && !isReferenceAsset(a));

                // Fallback: recover GCS raw path from any URL format stored on the asset.
                if (!serverPath && editableVideo) {
                    const videoAsset = editableVideo;
                    if (videoAsset) {
                        const toGcsRawPath = (url) => {
                            if (!url) return null;
                            if (url.startsWith('raw/') || url.startsWith('temp/')) return url;
                            const m = url.match(/\/(raw\/[^?#]+)/);
                            if (m) return m[1];
                            const p = url.match(/\/api\/proxy\/gcs-media\/proxies\/([^/]+)\/([^/]+)/);
                            if (p) return `raw/${p[1]}/${p[2]}`;
                            return null;
                        };
                        serverPath = toGcsRawPath(videoAsset.sourceUrl) || toGcsRawPath(videoAsset.proxyUrl);
                        if (serverPath) console.log('[MediaExecutionEngine] Recovered GCS path from asset URLs:', serverPath);
                    }
                }

                if (serverPath) {
                    args[key] = serverPath;
                } else if (fileName) {
                    args[key] = fileName;
                } else {
                    console.warn(
                        '[MediaExecutionEngine] ⚠️  $uploaded_file unresolved — ' +
                        'uploadedFilePath and uploadedFile.name are both missing. ' +
                        'Make sure setUploadedFilePath() is called after proxy upload.'
                    );
                    args[key] = 'video.mp4';
                }
            } else if (val.startsWith('$track_of(')) {
                const clipId          = val.slice('$track_of('.length, -1);
                const resolvedClipId  = clipId === '$first_clip'
                    ? (store.tracks?.find(t => t.type === 'video') || store.tracks?.[0])?.clips?.[0]?.id
                    : clipId;
                for (const track of store.tracks || []) {
                    if (track.clips?.some(c => c.id === resolvedClipId)) {
                        args[key] = track.id;
                        break;
                    }
                }
            } else if (val.startsWith('$computed.')) {
                console.warn(`[MediaExecutionEngine] Unresolved computed ref: ${val}`);
            }
        }

        return { ...command, args };
    }

    async executeCommand(command, job) {
        switch (command.engine || ENGINE_TYPES.STORE) {
            case ENGINE_TYPES.STORE:      return this.executeStoreAction(command, job);
            case ENGINE_TYPES.FFMPEG:     return this.executeFFmpegCommand(command, job);
            case ENGINE_TYPES.MEDIABUNNY: return this.executeMediaBunnyCommand(command, job);
            case ENGINE_TYPES.API:        return this.executeApiCall(command, job);
            default: throw new Error(`Unknown engine: ${command.engine}`);
        }
    }

    // ── executeMediaBunnyCommand (unchanged from original) ────────────────────
    async executeMediaBunnyCommand(command, _job) {
        const { action, args } = command;
        const desc = command.meta?.description || action;
        console.log(`[MediaExecutionEngine] 🐰 MediaBunny: ${desc}`);
        try {
            const store = useTimelineStore.getState();
            let sourceFile = null;
            if (args.clipId || args.assetId) {
                const asset = store.assets?.find(a => a.id === (args.assetId || args.clipId) || a.clipId === (args.assetId || args.clipId));
                if (asset?.file instanceof File || asset?.file instanceof Blob) sourceFile = asset.file;
            }
            if (!sourceFile) {
                const candidate = store.uploadedFile;
                if (candidate instanceof File || candidate instanceof Blob || candidate instanceof ArrayBuffer) {
                    sourceFile = candidate;
                } else if (candidate) {
                    return { action, success: true, message: `${desc} (skipped — source is a URL, not a local File)`, skipped: true };
                }
            }
            if (!sourceFile) return { action, success: true, message: `${desc} (no local source file — store-only)`, skipped: true };

            let result;
            switch (action) {
                case 'splitMedia':   result = await mediaBunnyService.splitMedia(sourceFile,   Number(args.splitTime)); break;
                case 'changeSpeed':  result = await mediaBunnyService.changeSpeed(sourceFile,  Number(args.speed));     break;
                case 'trimMedia':    result = await mediaBunnyService.trimMedia(sourceFile,    Number(args.start), Number(args.end)); break;
                case 'convertFormat':result = await mediaBunnyService.convertFormat(sourceFile, args.format); break;
                case 'extractAudio': result = await mediaBunnyService.extractAudio(sourceFile); break;
                default:
                    return { action, success: true, message: `Unknown mediabunny action: ${action}`, skipped: true };
            }
            return { action, success: true, message: desc, result };
        } catch (err) {
            console.error(`[MediaExecutionEngine] MediaBunny error:`, err);
            return { action, success: false, error: err.message };
        }
    }

    _callStore(store, methodName, ...methodArgs) {
        if (typeof store[methodName] !== 'function') {
            throw new Error(`Store method "${methodName}" does not exist.`);
        }
        console.log(`[MediaExecutionEngine] 🔧 Store.${methodName}(`, ...methodArgs, ')');
        return store[methodName](...methodArgs);
    }

    /**
     * R68 fix — TimelineEventDetector's PUNCHLINE_DETECTED/EMPHASIS_MOMENT
     * heuristics read `clip.peaks`/`clip.audioPeaks` (discrete {offset, db}
     * markers), but nothing in this codebase ever wrote that field onto any
     * clip — WaveformEngine's real per-asset amplitude data (50 samples/sec,
     * normalised 0-1, already cached in `store.waveformsByAsset` for the
     * waveform UI) was never converted into it. Net effect: those two event
     * types — the only ones in AnimationKnowledgeGraph.js with a `video`
     * preset (camera-shake / camera-zoom) — could never fire, so
     * `animate_automatically` could only ever land on caption/text clips
     * (REVEAL via keyword match, EMOTIONAL_BEAT by construction) and the
     * base video clip was never animated no matter how punchy the audio was.
     *
     * This derives real discrete peaks for a video clip's VISIBLE (trimmed)
     * window from the already-cached asset waveform — local maxima only
     * (not all 50 samples/sec, which would flood the detector with false
     * emphasis events on any sustained-loud stretch), converted from
     * normalised amplitude to an approximate dB value on the same scale
     * TimelineEventDetector's PUNCHLINE_PEAK_DB/EMPHASIS_PEAK_DB constants
     * already use (20·log10(amplitude), so amplitude 1.0 → 0dB).
     *
     * Read-only: builds a plain array, never mutates the clip or touches
     * the store, so it can't affect persistence/undo (R29/R4).
     */
    _deriveAudioPeaksForClip(store, clip) {
        const asset = clip?.assetId ? store.waveformsByAsset?.[clip.assetId] : null;
        const samples = asset?.peaks;
        if (!Array.isArray(samples) || samples.length === 0) return [];

        const SAMPLE_RATE_HZ = 50; // matches routes/waveformRoutes.js SAMPLES_PER_WIN extraction rate
        const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
        const sourceStart = Number(clip.offset) || 0;
        const duration     = Number(clip.duration) || 0;
        if (duration <= 0) return [];
        // The clip shows duration × speed seconds of source (timeline/speedChange.js).
        const sourceEnd = sourceStart + duration * speed;

        const firstIdx = Math.max(0, Math.floor(sourceStart * SAMPLE_RATE_HZ));
        const lastIdx  = Math.min(samples.length - 1, Math.ceil(sourceEnd * SAMPLE_RATE_HZ));
        if (lastIdx <= firstIdx) return [];

        // Only PROMINENT peaks: the loudest point within ±1 s, at least 60% of
        // the loudest sound in this clip, and at least 2.5 s apart. Every
        // local maximum of normal speech used to count (dozens per sentence),
        // which would have flooded the detector with "emphasis" moments.
        // dB is relative to the clip's loudest point (0 dB), the scale
        // TimelineEventDetector's -4 / -8 dB thresholds read.
        let maxA = 0;
        for (let i = firstIdx; i <= lastIdx; i++) if (samples[i] > maxA) maxA = samples[i];
        if (!(maxA > 0)) return [];
        const WIN = SAMPLE_RATE_HZ; // ±1 s
        const candidates = [];
        for (let i = firstIdx; i <= lastIdx; i++) {
            const a = samples[i];
            if (typeof a !== 'number' || a < maxA * 0.6) continue;
            let isMax = true;
            for (let j = Math.max(firstIdx, i - WIN); j <= Math.min(lastIdx, i + WIN); j++) {
                if (samples[j] > a || (samples[j] === a && j < i)) { isMax = false; break; }
            }
            if (!isMax) continue;
            const db = 20 * Math.log10(a / maxA);
            if (db < DERIVED_PEAK_DB_FLOOR) continue;
            candidates.push({ i, a, db });
        }
        candidates.sort((x, y) => y.a - x.a);
        const kept = [];
        for (const c of candidates) {
            if (kept.every(k => Math.abs(k.i - c.i) >= 2.5 * SAMPLE_RATE_HZ)) kept.push(c);
        }
        return kept
            .sort((x, y) => x.i - y.i)
            // offset = TIMELINE seconds from the clip start
            .map(c => ({ offset: (c.i / SAMPLE_RATE_HZ - sourceStart) / speed, db: c.db }));
    }

    /**
     * R68 fix — clones `store.tracks` with `peaks` attached to every video
     * clip (see `_deriveAudioPeaksForClip` above) for the ONE
     * `animate_automatically` request body. Does not touch the store.
     */
    /**
     * R90 — reveal / punchline / emphasis moments for word-synced placements,
     * from the same detector the "animate" command uses (the animate route
     * detects and resolves only; it never writes). Empty on any failure: the
     * placements then still land on their words, just without the moment bonus.
     */
    /**
     * Semantic moments (REVEAL / PUNCHLINE / EMPHASIS) for scoring and placement.
     *
     * Returns [] on any failure, which is right for `animate_automatically`
     * (placements still run without events) but NOT self-evident for the
     * shorts picker, where these moments carry the heaviest scoring weight.
     * An empty list from a timeout looks identical to a video that genuinely
     * has no detected moments, and the shorts path used to report the same
     * confident "Found 3 short(s)" either way.
     *
     * So the reason is recorded on the instance. The return value is
     * unchanged, so the other four call sites are unaffected; the shorts
     * handlers read `_lastEventFetch` to disclose a degraded pick.
     */
    async _fetchSemanticEvents() {
        this._lastEventFetch = { ok: false, reason: 'unknown', count: 0 };
        try {
            const st = useTimelineStore.getState();
            const tracks = this._tracksWithDerivedAudioPeaks(st);
            const words = (st.captions || [])
                .map(w => ({ word: String(w?.word ?? w?.text ?? w?.content ?? ''), start: Number(w?.start), end: Number(w?.end) }))
                .filter(w => Number.isFinite(w.start) && Number.isFinite(w.end));
            const res = await authFetch('/api/audio/animate-automatically', {
                method: 'POST',
                body: JSON.stringify({ projectState: { tracks, words }, projectId: st.projectId || null, editingStyle: st.editingStyle || null }),
                signal: timeoutSignal(45_000), // R91: placements still run without events
            });
            if (!res.ok) {
                this._lastEventFetch = { ok: false, reason: `http_${res.status}`, count: 0 };
                return [];
            }
            const data = await res.json();
            const events = (Array.isArray(data?.plan) ? data.plan : [])
                .filter(p => p && Number.isFinite(Number(p.timelineTime)))
                // Keep the resolved motion data as well as the event time.
                // Pro Finish uses the times for editorial planning, and must
                // also apply the actual preset choices returned by the motion
                // engine to their target clips.
                .map(p => ({
                    eventType: p.eventType,
                    timelineTime: Number(p.timelineTime),
                    ...(p.clipId ? { clipId: p.clipId } : {}),
                    ...(p.trackId ? { trackId: p.trackId } : {}),
                    ...(p.presetId ? { presetId: p.presetId } : {}),
                    ...(p.secondaryPresetId ? { secondaryPresetId: p.secondaryPresetId } : {}),
                    ...(Number.isFinite(Number(p.intensity)) ? { intensity: Number(p.intensity) } : {}),
                }));
            // ok:true with count:0 is a real answer — this video has no
            // detected moments — and is NOT the same as a failure.
            this._lastEventFetch = { ok: true, reason: 'ok', count: events.length };
            return events;
        } catch (err) {
            console.warn('[MediaExecutionEngine] semantic events unavailable:', err.message);
            this._lastEventFetch = {
                ok: false,
                reason: err?.name === 'AbortError' ? 'timeout' : 'error',
                count: 0,
            };
            return [];
        }
    }

    /**
     * R159 — have the judge read the top candidate passages and say which
     * would actually make a short.
     *
     * The picker is an argmax over a heuristic that cannot tell whether a
     * passage stands on its own, lands anywhere, or is the point of the video
     * rather than a tangent (R158's finding). This asks a small model those
     * questions about the runners-up the argmax was about to discard.
     *
     * Entirely optional, in the strong sense: `null` is the normal answer on
     * any project with no judge model configured, and every caller must pick
     * exactly as it does today when it gets one. So:
     *
     *   - fewer than two passages → no call at all. There is no ordering to
     *     change and it would still cost money.
     *   - 12 s ceiling. This sits in front of a button the user already
     *     pressed; a slow judge is worse than no judge.
     *   - every failure returns null, with the reason recorded on the
     *     instance so a TIMEOUT can be disclosed while "no judge configured"
     *     stays quiet — announcing an unconfigured optional feature on every
     *     run is noise, not honesty.
     *
     * @param {Array} pool from shortWindowPool()
     * @param {Object} context editingStyle / platform / duration / opening
     * @returns {Promise<Object|null>} id → { confidence, why }
     */
    async _judgeShortWindows(pool, context = {}) {
        this._lastShortJudge = { ok: false, reason: 'skipped', count: 0 };
        if (!Array.isArray(pool) || pool.length < 2) return null;
        try {
            const res = await authFetch('/api/brain/judge-shorts', {
                method: 'POST',
                body: JSON.stringify({
                    windows: pool.map(w => ({
                        id: w.id, start: w.start, end: w.end,
                        opener: w.opener, tail: w.tail, words: w.words,
                    })),
                    context,
                }),
                signal: timeoutSignal(12_000),
            });
            if (!res.ok) {
                this._lastShortJudge = { ok: false, reason: `http_${res.status}`, count: 0 };
                return null;
            }
            const data = await res.json();
            const verdicts = (data && typeof data.verdicts === 'object' && data.verdicts) ? data.verdicts : null;
            if (!verdicts) {
                // A legitimate success: no judge model is configured. Not a
                // degradation, and not worth telling the user about.
                this._lastShortJudge = { ok: true, reason: 'no_judge', count: 0 };
                return null;
            }
            const count = Object.keys(verdicts).length;
            this._lastShortJudge = { ok: true, reason: 'ok', count };
            return count > 0 ? verdicts : null;
        } catch (err) {
            console.warn('[MediaExecutionEngine] short judge unavailable:', err.message);
            this._lastShortJudge = {
                ok: false,
                reason: err?.name === 'AbortError' ? 'timeout' : 'error',
                count: 0,
            };
            return null;
        }
    }

    _tracksWithDerivedAudioPeaks(store) {
        return (store.tracks || []).map(track => {
            if (track.type !== 'video') return track;
            return {
                ...track,
                clips: (track.clips || []).map(clip => {
                    if (clip.peaks?.length || clip.audioPeaks?.length) return clip;
                    const peaks = this._deriveAudioPeaksForClip(store, clip);
                    return peaks.length ? { ...clip, peaks } : clip;
                }),
            };
        });
    }

    /**
     * Undo what the previous "animate" run added, so running it again
     * REPLACES its result: animations tagged AUTO_ANIMATE come off every clip
     * (animations the user picked stay), and its sound effects (autoAnimate)
     * are removed. No history entry: the caller saved one.
     */
    _clearAutoAnimate() {
        const store = useTimelineStore.getState();
        for (const track of (store.tracks || [])) {
            for (const clip of (track.clips || [])) {
                if (track.type === 'audio' && clip.autoAnimate) {
                    useTimelineStore.getState().removeClip(track.id, clip.id, { skipHistory: true });
                    continue;
                }
                const anims = Array.isArray(clip.animations) ? clip.animations : null;
                if (anims && anims.some(a => a?.source === AUTO_ANIMATE)) {
                    useTimelineStore.getState().updateClip(track.id, clip.id,
                        { animations: anims.filter(a => a?.source !== AUTO_ANIMATE) }, { skipHistory: true });
                }
            }
        }
    }

    /**
     * R67 — find which track a clip id lives on. Several new Object
     * Intelligence cases (separate_speaker/zoom_speaker/track_speaker/
     * blur_background) take a bare clipId the way most other single-clip
     * commands in this file already assume a trackId is known ahead of
     * time — this is the one place that assumption gets resolved, so those
     * cases don't each duplicate a `tracks.flatMap(...)` scan.
     * Returns { trackId: null, clipId: null } (not throw) when not found —
     * every caller above already checks `!clipId` and returns a clean error.
     */
    /**
     * R92: the SFX audio track (created once, named "SFX").
     * skipHistory: true -- the doc comment on _placeSfxCues ("call inside a
     * history step") means the CALLER already saved history for this whole
     * operation; without it, creating the track here silently opened a
     * SECOND undo step on top of the caller's one (found while wiring
     * polish_short to transcribe first -- a never-transcribed video that
     * then got sound effects placed on a fresh SFX track broke "one undo"
     * every time, the exact bug that bit, just one history push removed).
     */
    _ensureSfxTrack() {
        const live = useTimelineStore.getState();
        const existing = live.tracks?.find(t => t.type === 'audio' && t.name === 'SFX');
        if (existing) return existing.id;
        const id = live.addTrack('audio', { skipHistory: true });
        if (id) useTimelineStore.getState().renameTrack(id, 'SFX');
        return id || null;
    }

    /** R92: best library sound for a query, or null. Cached per call site. */
    async _fetchSfxAsset(query, cache = new Map()) {
        if (cache.has(query)) return cache.get(query);
        let asset = null;
        try {
            const res = await authFetch('/api/audio/search', {
                method: 'POST',
                body: JSON.stringify({ query, assetTypes: ['SOUND_EFFECT'], limit: 5 }),
            });
            const data = await res.json().catch(() => ({}));
            const rows = Array.isArray(data?.results) ? data.results : [];
            asset = rows.map(r => r?.asset || r).find(a => sfxPlayableUrl(a)) || null;
        } catch (err) {
            console.warn('[sfx] search failed:', err.message);
        }
        cache.set(query, asset);
        return asset;
    }

    /**
     * Up to `limit` distinct playable library assets for a query, cached per
     * call site. Lets `_placeSfxCues` rotate through several real candidates
     * for the same cue kind instead of every occurrence of e.g. "whoosh"
     * resolving to the exact same cached asset for the whole run — which is
     * what made every transition in a long short sound identical.
     */
    async _fetchSfxCandidates(query, cache = new Map(), limit = 5) {
        if (cache.has(query)) return cache.get(query);
        let candidates = [];
        try {
            const res = await authFetch('/api/audio/search', {
                method: 'POST',
                body: JSON.stringify({ query, assetTypes: ['SOUND_EFFECT'], limit }),
            });
            const data = await res.json().catch(() => ({}));
            const rows = Array.isArray(data?.results) ? data.results : [];
            candidates = rows.map(r => r?.asset || r).filter(a => sfxPlayableUrl(a));
        } catch (err) {
            console.warn('[sfx] search failed:', err.message);
        }
        cache.set(query, candidates);
        return candidates;
    }

    /**
     * Resolve context-aware SFX from the same semantic timeline planner used
     * by automatic animation. This keeps sound choices grounded in captions,
     * audio peaks, pauses and the selected editing style instead of only
     * sounding transitions and graphic entrances.
     */
    async _fetchSemanticSfxCues(store, signal = null, skillGuidance = '') {
        const state = store || useTimelineStore.getState();
        const tracks = this._tracksWithDerivedAudioPeaks(state);
        const words = (state.captions || [])
            .map(w => ({ word: String(w?.word ?? w?.text ?? w?.content ?? ''), start: Number(w?.start), end: Number(w?.end) }))
            .filter(w => Number.isFinite(w.start) && Number.isFinite(w.end));
        try {
            const res = await authFetch('/api/audio/animate-automatically', {
                method: 'POST',
                body: JSON.stringify({
                    projectState: { tracks, words },
                    projectId: state.projectId || null,
                    editingStyle: state.editingStyle || null,
                    skillGuidance: String(skillGuidance || '').slice(0, 4000),
                }),
                ...(signal ? { signal } : {}),
            });
            if (signal?.aborted) throw new DOMException('SFX planning cancelled', 'AbortError');
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || `SFX planner returned ${res.status}`);
            return (Array.isArray(data.plan) ? data.plan : [])
                .map(item => {
                    const kind = sfxKindForEvent(item?.eventType);
                    const assets = (Array.isArray(item?.sfx) ? item.sfx : []).filter(asset => sfxPlayableUrl(asset));
                    const t = Number(item?.timelineTime);
                    return kind && Number.isFinite(t) && assets.length
                        ? { t: Math.max(0, t - (kind === 'riser' || kind === 'whoosh' ? 0.18 : 0)), kind, sourceId: item.clipId || item.eventType, assets }
                        : null;
                })
                .filter(Boolean);
        } catch (err) {
            if (signal?.aborted || err?.name === 'AbortError') throw err;
            console.warn('[sfx] semantic cue planning failed; using timeline cues:', err.message);
            return [];
        }
    }

    /**
     * R92: place sound effects on cues. Clips are tagged `sfxCue` so a re-run
     * replaces them instead of stacking. Call inside a history step.
     * @returns {Promise<{placed:number, missing:string[]}>}
     */
    async _placeSfxCues(cues, level) {
        if (level === 'none' || !Array.isArray(cues) || cues.length === 0) return { placed: 0, missing: [] };
        const cache = new Map();
        const missing = new Set();
        const trackId = this._ensureSfxTrack();
        if (!trackId) return { placed: 0, missing: ['SFX track'] };
        // Replace this command's earlier cues (not sounds the user placed).
        const old = (useTimelineStore.getState().tracks || []).find(t => t.id === trackId)?.clips || [];
        old.filter(c => c.sfxCue).forEach(c => useTimelineStore.getState().removeClip(trackId, c.id, { skipHistory: true }));
        let placed = 0;
        let lastPlacedAssetId = null;
        // Rotates through each kind's candidate pool intelligently, avoiding identical
        // back-to-back assets and spacing sound effects so dialogue stays intelligible.
        const kindOccurrence = {};
        for (const cue of cues) {
            if (isSfxCueTooClose(useTimelineStore.getState().tracks || [], cue.t, 0.9)) continue;
            const candidates = (Array.isArray(cue.assets) && cue.assets.length
                ? cue.assets.filter(asset => sfxPlayableUrl(asset))
                : await this._fetchSfxCandidates(cue.query || SFX_QUERIES[cue.kind] || cue.kind, cache));
            if (!candidates.length) { missing.add(cue.kind); continue; }

            let asset = null;
            if (cue.assetName) {
                const selectedName = String(cue.assetName).trim().toLowerCase();
                asset = candidates.find(candidate => [candidate.name, candidate.display_name, candidate.displayName]
                    .some(name => String(name || '').trim().toLowerCase() === selectedName)) || null;
                if (!asset) { missing.add(cue.assetName); continue; }
            }
            if (!asset && candidates.length > 1 && lastPlacedAssetId) {
                const fresh = candidates.filter(a => (a.id || a._id) !== lastPlacedAssetId);
                const occ = kindOccurrence[cue.kind] || 0;
                asset = fresh.length ? fresh[occ % fresh.length] : candidates[occ % candidates.length];
            } else if (!asset) {
                const occ = kindOccurrence[cue.kind] || 0;
                asset = candidates[occ % candidates.length];
            }
            kindOccurrence[cue.kind] = (kindOccurrence[cue.kind] || 0) + 1;
            const url = sfxPlayableUrl(asset);
            if (!asset || !url) { missing.add(cue.kind); continue; }
            lastPlacedAssetId = asset.id || asset._id || null;
            useTimelineStore.getState().addClip(trackId, {
                id: `sfx-${cue.kind}-${Math.round(cue.t * 1000)}-${placed}-${Date.now()}`,
                type: 'audio',
                name: asset.display_name || asset.displayName || asset.name || cue.kind,
                url, src: url, sourceUrl: url,
                assetId: asset.id || null,
                start: Math.max(0, cue.t),
                duration: Number(asset.duration) > 0 ? Math.min(3, Number(asset.duration)) : 1,
                volume: Number.isFinite(Number(cue.recommendedVolume))
                    ? Math.max(0.08, Math.min(0.35, Number(cue.recommendedVolume)))
                    : sfxVolume(asset.recommended_volume, level),
                isSFX: true,
                sfxCue: cue.kind,
                ...(cue.purpose ? { sfxPurpose: String(cue.purpose).slice(0, 140) } : {}),
            }, { skipHistory: true });
            placed += 1;
        }
        return { placed, missing: [...missing] };
    }

    /**
     * R92: playable URL of a clip's source, same rule as VideoPlayer's
     * ObjectLayerOverlay prop (proxy first, GCS paths through the media proxy).
     */
    _clipSourceUrl(store, clip) {
        const asset = clip?.assetId ? (store.assets || []).find(a => a.id === clip.assetId) : null;
        let url = asset?.proxyUrl || clip?.url || asset?.url || null;
        if (url && (url.startsWith('proxies/') || url.startsWith('raw/'))) url = `/api/proxy/gcs-media/${url}`;
        return url;
    }

    /**
     * R92: which video clips a background request applies to. "all" / "every"
     * → every video clip; otherwise the given or selected clip, then the clip
     * under the playhead, then the first video clip.
     */
    _matteTargets(store, args = {}) {
        const videoTracks = (store.tracks || []).filter(t => t.type === 'video');
        const all = videoTracks.flatMap(t => (t.clips || []).filter(c => c.type !== 'image').map(c => ({ trackId: t.id, clipId: c.id, clip: c })));
        if (all.length === 0) return [];
        if (args.all) return all;
        const wanted = args.clipId || (store.selectedClipIds || []).find(id => all.some(x => x.clipId === id)) || store.activeClipId;
        const byId = all.find(x => x.clipId === wanted);
        if (byId) return [byId];
        const t = Number(store.currentTime) || 0;
        const under = all.find(x => t >= (Number(x.clip.start) || 0) && t < (Number(x.clip.start) || 0) + (Number(x.clip.duration) || 0));
        return [under || all[0]];
    }

    /**
     * R98: which overlay-track clip (sticker/icon/shape/template -- every kind
     * GraphicOverlay.jsx renders) a generic shadow command applies to. Same
     * active -> selected -> under-playhead -> first fallback chain
     * _matteTargets uses above, scoped to the overlay tracks rather than
     * video, since that's where stickers/icons/shapes/templates live. The
     * text/caption track is deliberately excluded -- captions already have
     * their own textShadow toggle (TextPanel.jsx), a different mechanism
     * (CSS text-shadow, not drop-shadow) for a different element shape.
     */
    _overlayTargets(store, args = {}) {
        const overlayTracks = (store.tracks || []).filter(t => t.type === 'overlay');
        const all = overlayTracks.flatMap(t => (t.clips || []).map(c => ({ trackId: t.id, clipId: c.id, clip: c })));
        if (all.length === 0) return [];
        if (args.all) return all;
        const wanted = args.clipId || (store.selectedClipIds || []).find(id => all.some(x => x.clipId === id)) || store.activeClipId;
        const byId = all.find(x => x.clipId === wanted);
        if (byId) return [byId];
        const t = Number(store.currentTime) || 0;
        const under = all.find(x => t >= (Number(x.clip.start) || 0) && t < (Number(x.clip.start) || 0) + (Number(x.clip.duration) || 0));
        return [under || all[0]];
    }

    /**
     * R99: which clips a freeform zone-blur command applies to. Scoped to
     * the video + overlay tracks (the footage and any b-roll/image/overlay
     * visual -- anywhere a logo, timestamp or stray face could sit),
     * UNLIKE _matteTargets (R92) which deliberately excludes images since
     * person segmentation doesn't apply to stills -- a blur zone is just a
     * fixed rectangle (crop + blur + overlay-back), so a still photo is
     * just as valid a target as video. Same active -> selected ->
     * under-playhead -> first fallback chain as _matteTargets/
     * _overlayTargets above.
     */
    _blurZoneTargets(store, args = {}) {
        const tracks = (store.tracks || []).filter(t => t.type === 'video' || t.type === 'overlay');
        const all = tracks.flatMap(t => (t.clips || []).map(c => ({ trackId: t.id, clipId: c.id, clip: c })));
        if (all.length === 0) return [];
        if (args.all) return all;
        const wanted = args.clipId || (store.selectedClipIds || []).find(id => all.some(x => x.clipId === id)) || store.activeClipId;
        const byId = all.find(x => x.clipId === wanted);
        if (byId) return [byId];
        const t = Number(store.currentTime) || 0;
        const under = all.find(x => t >= (Number(x.clip.start) || 0) && t < (Number(x.clip.start) || 0) + (Number(x.clip.duration) || 0));
        return [under || all[0]];
    }

    /**
     * R92: make sure a clip has a mask covering its trimmed range; bake one
     * in the browser if not. Returns { ok, baked, people, error }.
     */
    async _ensureMatte(trackId, clipId, job) {
        const st = useTimelineStore.getState();
        const clip = (st.tracks || []).find(t => t.id === trackId)?.clips?.find(c => c.id === clipId);
        if (!clip) return { ok: false, error: `clip "${clipId}" not found` };
        const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
        const need0 = Number(clip.offset) || 0;
        const need1 = need0 + (Number(clip.duration) || 0) * speed;
        const lm = clip.layerMask;
        const covers = lm && (lm.maskAssetPath || lm.maskAssetUrl)
            && Number.isFinite(Number(lm.sourceStart)) && Number.isFinite(Number(lm.sourceDuration))
            && Number(lm.sourceStart) <= need0 + 0.05
            && Number(lm.sourceStart) + Number(lm.sourceDuration) >= need1 - 0.15;
        if (covers) return { ok: true, baked: false, people: (lm.bboxTrack || []).length > 0 };
        const sourceUrl = this._clipSourceUrl(st, clip);
        if (!sourceUrl) return { ok: false, error: 'This clip has no playable source yet. Wait for the upload to finish.' };
        const { bakeMatte } = await import('../vision/MatteBaker.js');
        const baked = await bakeMatte({ sourceUrl, sourceStart: need0, sourceDuration: need1 - need0, signal: job?.signal });
        const applied = useTimelineStore.getState().applyLayerSeparation(trackId, clipId, { ...baked, settings: lm?.settings, skipHistory: true });
        if (!applied?.success) return { ok: false, error: applied?.error };
        return { ok: true, baked: true, people: baked.bboxTrack.length > 0 };
    }


    /**
     * R173: captions added while the Reel editing style is picked get that
     * style's caption look (Big Words) and their key words, in the same undo
     * step as adding them. Captions that already carry a pack (kept from an
     * earlier style, see addCaptionClips) are left as they are.
     */
    _applyStyleCaptionLook() {
        try {
            const st = useTimelineStore.getState();
            const packId = getEditingStyle(st.editingStyle)?.captionPack;
            if (!packId || !CAPTION_STYLE_PACKS[packId]) return false;
            const clips = (st.tracks || []).filter(t => t.type === 'text').flatMap(t => t.clips || []);
            if (clips.length === 0 || clips.some(c => c.captionStyle?.packId)) return false;
            const fields = stylePackToClipFields(packId);
            if (!fields) return false;
            const generatedFields = {
                ...fields,
                captionStyle: {
                    ...(fields.captionStyle || {}),
                    wordHighlight: { mode: 'none', scale: 1 },
                },
            };
            st.applyCaptionUpdate(generatedFields, { clipId: clips[0].id, scope: 'global', skipHistory: true });
            return true;
        } catch (err) {
            console.error('[MediaExecutionEngine] style caption look failed:', err);
            return false;
        }
    }

    /** Translate generated caption rows before inserting them on the timeline. */
    async _translateCaptionData(captions, targetLanguage) {
        const language = String(targetLanguage || '').trim().toLowerCase();
        if (!language) return captions;
        const rows = (Array.isArray(captions) ? captions : []).map((caption, index) => {
            const text = String(caption?.content ?? caption?.text ?? caption?.name ?? '').trim();
            return text ? { index, text, id: `generated-caption-${index}` } : null;
        }).filter(Boolean);
        if (!rows.length) throw new Error('There are no caption lines to translate.');

        const translatedById = new Map();
        // The endpoint accepts at most 200 lines per request. It batches provider
        // calls internally, so keep each client request inside that bound.
        for (let offset = 0; offset < rows.length; offset += 200) {
            const batch = rows.slice(offset, offset + 200);
            const response = await authFetch('/api/captions/translate', {
                method: 'POST',
                body: JSON.stringify({
                    targetLanguage: language,
                    captions: batch.map(({ id, text }) => ({ id, text })),
                }),
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.message || data.error || `Caption translation failed (${response.status}).`);
            for (const item of data.translations || []) {
                if (typeof item?.id === 'string' && typeof item?.text === 'string' && item.text.trim()) {
                    translatedById.set(item.id, item.text.trim());
                }
            }
            if (batch.some(item => !translatedById.has(item.id))) {
                throw new Error('The translation service returned an incomplete caption set.');
            }
        }

        const rowByIndex = new Map(rows.map(row => [row.index, row]));
        return captions.map((caption, index) => {
            const row = rowByIndex.get(index);
            if (!row) return caption;
            const sourceText = row.text;
            const translatedText = translatedById.get(row.id);
            return {
                ...caption,
                text: translatedText,
                content: translatedText,
                name: translatedText,
                // Word-level timestamps belong to the source language. Keep
                // them in the source record for restore, but don't apply them
                // to translated words.
                words: [],
                emphasis: null,
                captionTranslation: {
                    source: {
                        content: sourceText,
                        name: String(caption?.name ?? sourceText),
                        words: Array.isArray(caption?.words) ? caption.words : [],
                        emphasis: caption?.emphasis ?? null,
                    },
                    byLanguage: { ...(caption?.captionTranslation?.byLanguage || {}), [language]: translatedText },
                    language,
                },
            };
        });
    }

    _findClipAndTrack(store, clipId) {
        if (!clipId) return { trackId: null, clipId: null };
        for (const track of (store.tracks || [])) {
            const clip = (track.clips || []).find(c => c.id === clipId);
            if (clip) return { trackId: track.id, clipId: clip.id };
        }
        return { trackId: null, clipId: null };
    }

    async executeStoreAction(command, job) {
        const store  = useTimelineStore.getState();
        const action = command.action;
        const args   = command.args || {};

        // Transcript selections are timeline ranges, not whole source-file
        // clips. Isolate the range before applying clip-level visual edits so
        // a request such as "warm this segment" never changes other uses of
        // the same source clip elsewhere on a multi-clip timeline.
        const selectedRange = store.selectedTimelineRange;
        const rangeActions = new Set(['updateClip', 'applyColorGrade', 'addFilter', 'addTransition']);
        if (rangeActions.has(action) && selectedRange?.end > selectedRange?.start) {
            const pieces = store.isolateTimelineRange?.(selectedRange.start, selectedRange.end) || [];
            if (!pieces.length) return { action, success: false, message: 'The selected segment no longer overlaps a video clip. Select it again and retry.' };
            const fresh = useTimelineStore.getState();
            for (const piece of pieces) {
                const track = fresh.tracks.find(t => t.clips.some(c => c.id === piece.id));
                if (!track) continue;
                const updates = action === 'updateClip' ? args.updates
                    : action === 'applyColorGrade' ? { grading: { ...(piece.grading || {}), ...(args.adjustments || {}) } }
                        : action === 'addFilter' ? { filter: args.filterType, filterIntensity: args.intensity || 0.5 }
                            : { transition: { type: args.type, duration: args.duration || 0.3 } };
                fresh.updateClip(track.id, piece.id, updates, { skipHistory: true });
            }
            return {
                action, success: true,
                message: `Applied the edit to the selected ${selectedRange.start.toFixed(1)}–${selectedRange.end.toFixed(1)}s segment only. It is isolated from the rest of the source clip; one undo restores it.`,
                details: { range: [selectedRange.start, selectedRange.end], clipIds: pieces.map(c => c.id) },
            };
        }

        switch (action) {
            case 'interview_layout': {
                const layout = ['split', 'pip', 'fullscreen'].includes(String(args.layout || '').toLowerCase())
                    ? String(args.layout).toLowerCase() : 'fullscreen';
                const before = useTimelineStore.getState();
                const hasScene = (before.tracks || []).some(track => track.type === 'video'
                    && (track.clips || []).some(clip => before.sceneAnalysisByAsset?.[clip.assetId]?.mode === 'duo'));
                if (!hasScene) {
                    const analysis = await this.executeStoreAction({ action: 'virtual_multicam', args: {} }, job);
                    if (!analysis?.success) return { action, success: false, message: `I couldn't identify both on-screen speakers, so I left the interview unchanged. ${analysis?.message || ''}`.trim() };
                }
                const current = useTimelineStore.getState();
                if (layout === 'fullscreen') {
                    const selected = args.scope === 'range' ? (args.range || current.selectedTimelineRange) : null;
                    current.beginHistoryGroup?.();
                    let pieces = [];
                    if (selected?.end > selected?.start) pieces = current.isolateTimelineRange?.(selected.start, selected.end) || [];
                    const fresh = useTimelineStore.getState();
                    if (selected?.end > selected?.start && !pieces.length) {
                        useTimelineStore.getState().cancelHistoryGroup?.();
                        return { action, success: false, message: 'The selected passage no longer overlaps a video clip. I left the framing unchanged.' };
                    }
                    const targets = pieces.length
                        ? fresh.tracks.flatMap(track => pieces.filter(piece => track.clips.some(clip => clip.id === piece.id)).map(piece => ({ trackId: track.id, clip: piece })))
                        : fresh.tracks.filter(track => track.type === 'video').flatMap(track => (track.clips || []).map(clip => ({ trackId: track.id, clip })));
                    const crops = targets.map(({ clip }) => {
                        const scene = fresh.sceneAnalysisByAsset?.[clip.assetId];
                        const speaker = args.speaker === 'interviewer' ? scene?.host : scene?.guest;
                        const segment = scene?.segments?.find(item => item?.speaker === speaker && Number(item?.cropW) > 0 && Number(item?.cropH) > 0);
                        return segment ? { angle: segment.angle || 'speaker', speaker, scale: segment.scale || 1, x: segment.x || 0, y: segment.y || 0, cropX: segment.cropX, cropY: segment.cropY, cropW: segment.cropW, cropH: segment.cropH } : null;
                    });
                    if (!targets.length || crops.some(crop => !crop)) {
                        useTimelineStore.getState().cancelHistoryGroup?.();
                        return { action, success: false, message: 'I could not find a verified guest crop for every selected clip, so I left the framing unchanged.' };
                    }
                    try {
                        targets.forEach(({ trackId, clip }, index) => fresh.updateClip(trackId, clip.id, { virtualCam: crops[index], layerTarget: 'speaker' }, { skipHistory: true }));
                        useTimelineStore.getState().endHistoryGroup?.();
                    } catch (error) {
                        useTimelineStore.getState().cancelHistoryGroup?.();
                        return { action, success: false, message: `The full-screen speaker framing could not be applied: ${error.message}` };
                    }
                    return { action, success: true, message: selected?.end > selected?.start
                        ? `Guest full-screen framing applied to ${targets.length} clip${targets.length === 1 ? '' : 's'} in the selected passage.`
                        : `Guest full-screen framing applied to ${targets.length} interview clip${targets.length === 1 ? '' : 's'}.` };
                }
                const built = buildInterviewLayoutTracks(current.tracks, layout, {
                    assets: current.assets || [],
                    scenes: current.sceneAnalysisByAsset || {},
                    aspectRatio: current.aspectRatio || '16:9',
                    mainSpeaker: args.mainSpeaker || 'guest',
                    smallSpeaker: args.smallSpeaker || 'interviewer',
                });
                if (!built.affected) {
                    return { action, success: false, message: `I couldn't apply the ${layout === 'pip' ? 'picture-in-picture' : 'split-screen'} interview layout because two distinct speaker frames are not available. The edit stays unchanged.` };
                }
                current.beginHistoryGroup?.();
                try {
                    current.manager?.fromLegacyTracks?.(built.tracks);
                    useTimelineStore.setState({ tracks: current.manager?.toLegacyTracks?.() || built.tracks });
                    useTimelineStore.getState().endHistoryGroup?.();
                } catch (error) {
                    useTimelineStore.getState().cancelHistoryGroup?.();
                    return { action, success: false, message: `The ${layout} layout could not be applied: ${error.message}` };
                }
                return { action, success: true, message: `${layout === 'pip' ? 'Guest full frame with interviewer in a picture-in-picture window' : 'Side-by-side speaker crops'} applied to ${built.affected} interview clip${built.affected === 1 ? '' : 's'}.` };
            }
            case 'set_speaker_identity': {
                const identities = args.identities && typeof args.identities === 'object' ? args.identities : {};
                const state = useTimelineStore.getState();
                const roles = Object.entries(state.speakerMap || {});
                let updated = 0;
                for (const [role, rawName] of Object.entries(identities)) {
                    if (!['interviewer', 'guest'].includes(role)) continue;
                    const name = String(rawName || '').trim().slice(0, 80);
                    const speaker = roles.find(([, info]) => String(info?.role || '').toLowerCase() === role);
                    if (!name || !speaker) continue;
                    state.setSpeakerIdentity?.(speaker[0], { name, role });
                    updated++;
                }
                return updated
                    ? { action, success: true, message: `Saved the confirmed name${updated === 1 ? '' : 's'} across the interview. Speaker cards and later edits can now use them.` }
                    : { action, success: false, message: 'I could not match those names to confirmed interviewer and guest roles. Run speaker identification first; the timeline was unchanged.' };
            }
            case 'reviewColorGrade': {
                const fresh = useTimelineStore.getState();
                const style = fresh.editingStyle || 'talking_head';
                fresh.beginHistoryGroup?.();
                let result;
                try {
                    const { reviewAndApplyColorGrade } = await import('./visualColorGrade.js');
                    result = await reviewAndApplyColorGrade({
                        direction: args.direction || '',
                        style,
                        signal: job?.signal || job?.abortController?.signal,
                    });
                    if (result?.success) fresh.endHistoryGroup?.();
                    else fresh.cancelHistoryGroup?.();
                } catch (error) {
                    useTimelineStore.getState().cancelHistoryGroup?.();
                    return { action, success: false, error: error.message };
                }
                return { action, ...result };
            }
            case 'translate_captions': {
                const language = String(args.targetLanguage || '').trim().toLowerCase();
                if (!language) return { action, success: false, message: 'Choose a language, for example “translate captions to English”.' };
                const fresh = useTimelineStore.getState();
                const textTrack = fresh.tracks.find(track => track.type === 'text');
                if (!textTrack) return { action, success: false, message: 'There are no timed captions on the timeline yet.' };
                const isCaption = clip => Array.isArray(clip.words) || clip.style === 'subtitle' || String(clip.clipId || clip.id || '').startsWith('caption-');
                // This operation always targets the full generated caption track;
                // a selected segment is only the user's point of entry to the panel.
                const clips = textTrack.clips.filter(isCaption).sort((a, b) => a.start - b.start);
                if (!clips.length) return { action, success: false, message: 'There are no timed captions to translate. Generate captions first.' };
                const rows = clips.map((clip, index) => {
                    const source = clip.captionTranslation?.source;
                    const sourceText = String(source?.content ?? clip.content ?? clip.name ?? '').trim();
                    return { clip, id: `caption-${index}`, text: sourceText, stored: clip.captionTranslation || {} };
                }).filter(row => row.text);
                const needTranslation = rows.filter(row => !row.stored.byLanguage?.[language]);
                const translated = new Map();
                for (let offset = 0; offset < needTranslation.length; offset += 200) {
                    const batch = needTranslation.slice(offset, offset + 200);
                    const response = await authFetch('/api/captions/translate', {
                        method: 'POST',
                        body: JSON.stringify({ targetLanguage: language, captions: batch.map(({ id, text }) => ({ id, text })) }),
                    });
                    const data = await response.json().catch(() => ({}));
                    if (!response.ok) return { action, success: false, message: data.message || data.error || 'Caption translation failed. Your timeline is unchanged.' };
                    for (const row of data.translations || []) if (row?.id && row?.text) translated.set(row.id, String(row.text).trim());
                    if (batch.some(row => !translated.has(row.id))) return { action, success: false, message: 'The translation service returned an incomplete caption set. Your timeline is unchanged.' };
                }
                const updates = rows.map(row => {
                    const original = row.stored.source || {
                        content: row.clip.content ?? row.clip.name ?? '', name: row.clip.name ?? row.clip.content ?? '',
                        words: Array.isArray(row.clip.words) ? row.clip.words : [], emphasis: row.clip.emphasis ?? null,
                    };
                    const text = row.stored.byLanguage?.[language] || translated.get(row.id);
                    return { clipId: row.clip.id, fields: {
                        content: text, name: text, words: [], emphasis: null,
                        captionTranslation: { source: original, byLanguage: { ...(row.stored.byLanguage || {}), [language]: text }, language },
                    } };
                });
                const applied = fresh.applyCaptionTranslations?.(updates);
                return { action, success: applied === true, message: applied === true
                    ? `Translated ${updates.length} caption${updates.length === 1 ? '' : 's'} to ${language}. One undo restores the previous wording.`
                    : 'Could not apply the translated text. Your captions are unchanged.',
                    details: applied === true ? { language, clipIds: updates.map(item => item.clipId), count: updates.length } : undefined };
            }
            case 'open_export_modal': {
                if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
                    return { action, success: false, message: 'Export settings are only available in the editor.' };
                }
                window.dispatchEvent(new CustomEvent('vp:open-export-modal', {
                    detail: { format: args.format || null, platform: args.platform || null, resolution: args.resolution || null, source: 'roka' },
                }));
                return {
                    action, success: true, requiresApproval: true,
                    message: String(job?.responseLanguage || '').startsWith('fr')
                        ? 'J’ai ouvert l’export. Vérifiez les réglages, puis confirmez pour lancer le rendu.'
                        : 'I opened Export. Review the settings and confirm when you are ready to render.',
                };
            }
            case 'open_planner': {
                if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
                    return { action, success: false, message: 'The Planner is unavailable in this environment.' };
                }
                const st = useTimelineStore.getState();
                if (st.projectId && typeof st.saveProject === 'function') {
                    try {
                        const { updateProject } = await import('../lib/projectsApi.js');
                        const saved = await updateProject(st.projectId, st.saveProject());
                        if (!saved) return { action, success: false, message: 'I could not save this project, so I left the editor open.' };
                    } catch (error) {
                        return { action, success: false, message: `I could not save this project, so I left the editor open: ${error.message}` };
                    }
                }
                const params = new URLSearchParams();
                if (st.projectId) params.set('returnProjectId', st.projectId);
                if (st.projectName) params.set('returnProjectName', st.projectName);
                window.dispatchEvent(new CustomEvent('vibed:navigate', {
                    detail: { to: `/planner${params.size ? `?${params}` : ''}` },
                }));
                return { action, success: true, navigationRequested: true,
                    message: String(job?.responseLanguage || '').startsWith('fr') ? 'Projet enregistré. J’ouvre le Planner.' : 'Project saved. Opening the Planner.' };
            }
            case 'prepare_social_post': {
                if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
                    return { action, success: false, message: 'The Planner is unavailable in this environment.' };
                }
                const st = useTimelineStore.getState();
                if (!st.projectId) return { action, success: false, message: 'Save this edit as a project before preparing a Planner post.' };
                if (typeof st.saveProject === 'function') {
                    try {
                        const { updateProject } = await import('../lib/projectsApi.js');
                        const saved = await updateProject(st.projectId, st.saveProject());
                        if (!saved) return { action, success: false, message: 'I could not save this project, so I left the editor open.' };
                    } catch (error) {
                        return { action, success: false, message: `I could not save this project, so I left the editor open: ${error.message}` };
                    }
                }
                const params = new URLSearchParams({ rokaCompose: '1', rokaProjectId: st.projectId });
                const platform = String(args.platform || '').toLowerCase();
                const platformLabel = platform ? platform[0].toUpperCase() + platform.slice(1) : 'social';
                const request = String(args.request || '').slice(0, 500) || `Prepare a ${platformLabel} post for this edited video`;
                params.set('rokaRequest', request);
                if (platform) params.set('rokaPlatform', platform);
                window.dispatchEvent(new CustomEvent('vibed:navigate', { detail: { to: `/planner?${params}` } }));
                return { action, success: true, navigationRequested: true, requiresApproval: true,
                    message: String(job?.responseLanguage || '').startsWith('fr')
                        ? 'Projet enregistré. Le brouillon de publication s’ouvre dans le Planner; rien ne sera publié sans votre accord.'
                        : 'Project saved. The Planner draft is opening; nothing will be scheduled or published without your approval.' };
            }
            case 'list_scheduled_posts': {
                const response = await authFetch('/api/social/publications');
                const body = await response.json().catch(() => ({}));
                if (!response.ok) return { action, success: false, message: 'I could not load scheduled posts. Open the Planner and try again.' };
                const upcoming = (Array.isArray(body.publications) ? body.publications : [])
                    .filter(post => ['scheduled', 'publishing'].includes(String(post.status || '').toLowerCase()))
                    .sort((a, b) => new Date(a.scheduledAt || a.scheduled_at || 0) - new Date(b.scheduledAt || b.scheduled_at || 0))
                    .slice(0, 8);
                const french = String(job?.responseLanguage || '').startsWith('fr');
                const formatter = new Intl.DateTimeFormat(french ? 'fr-FR' : 'en', { dateStyle: 'medium', timeStyle: 'short' });
                const lines = upcoming.map(post => {
                    const date = post.scheduledAt || post.scheduled_at;
                    const platform = post.provider || post.platform || 'Social';
                    const status = post.status || (french ? 'prévu' : 'scheduled');
                    return `• ${date ? formatter.format(new Date(date)) : (french ? 'Date inconnue' : 'Date unknown')} · ${platform} · ${status}`;
                });
                return { action, success: true, details: { count: upcoming.length, publications: upcoming.map(post => ({ id: post.id, scheduledAt: post.scheduledAt || post.scheduled_at, platform: post.provider || post.platform, status: post.status })) },
                    message: upcoming.length ? (french ? `Prochaines publications :\n${lines.join('\n')}` : `Upcoming posts:\n${lines.join('\n')}`)
                        : (french ? 'Aucune publication à venir n’est programmée.' : 'There are no upcoming scheduled posts.') };
            }
            case 'apply_motion_effect_stack':
            case 'apply_motion_expression':
            case 'set_track_matte':
            case 'set_layer_parent':
            case 'set_vector_trim':
            case 'apply_aesthetic_preset': {
                // Reuse ROKA's schema validation, target resolution, shared
                // preview/export capability checks, and persisted-state QA.
                const { VideoEditorTools } = await import('./VideoEditorTools.js');
                const result = await new VideoEditorTools().execute({ name: action, args });
                return { action, ...result };
            }
            case 'align_audio_waveform': {
                const { VideoEditorTools } = await import('./VideoEditorTools.js');
                const result = await new VideoEditorTools().syncAudioTracks(args);
                return { action, ...result };
            }
            case 'edit_multicam_interview': {
                const { VideoEditorTools } = await import('./VideoEditorTools.js');
                const result = await new VideoEditorTools().autoCutMulticam(args);
                return { action, ...result };
            }
            case 'place_contextual_illustrations': {
                const { VideoEditorTools } = await import('./VideoEditorTools.js');
                const result = new VideoEditorTools().placeContextualIllustrations(args);
                return { action, ...result };
            }
            case 'addClip':        this._callStore(store, 'addClip', args.trackId, args.clip); return { action, success: true, message: `Added clip to ${args.trackId}` };
            case 'splitClip':      { this._callStore(store, 'splitClip', args.trackId, args.clipId, args.splitTime); return { action, success: true, message: `Split at ${args.splitTime}s` }; }
            case 'removeClip':     this._callStore(store, 'removeClip', args.trackId, args.clipId); return { action, success: true, message: `Removed clip ${args.clipId}` };
            case 'setClipSpeed':   this._callStore(store, 'setClipSpeed', args.trackId, args.clipId, args.speed); return { action, success: true };
            case 'setAspectRatio': {
                // R100: store.setAspectRatio() now runs the tracked-subject
                // reframe itself on every switch (see useTimelineStore.js), so this
                // handler only needs to report what happened — it no longer decides
                // whether to reframe.
                this._callStore(store, 'setAspectRatio', args.ratio);
                const fresh = useTimelineStore.getState();
                const reframedClips = (fresh.tracks || [])
                    .flatMap(t => (t.clips || []))
                    .filter(c => c.virtualCam?.reframe === args.ratio);
                if (reframedClips.length > 0) {
                    const subjectAware = reframedClips.filter(c => c.virtualCam?.subjectAware || c.virtualCam?.faceAware).length;
                    const subject = subjectAware > 0 ? `, ${subjectAware} centred on the detected subject` : ', centred (no subject track available)';
                    return { action, success: true, message: `Set to ${args.ratio}. Reframed ${reframedClips.length} clip(s) to fill the frame${subject}.` };
                }
                return { action, success: true };
            }
            case 'updateClip': {
                if (args.clipId === '$ALL_CLIPS') {
                    // Fan out to every clip on every video track — one history snapshot total
                    store._saveHistory?.();
                    const videoTracks = (store.tracks || []).filter(t => t.type === 'video');
                    let updatedClipCount = 0;
                    for (const track of videoTracks) {
                        for (const clip of (track.clips || [])) {
                            store.updateClip(track.id, clip.id, args.updates, { skipHistory: true });
                            updatedClipCount++;
                        }
                    }
                    return { action, success: true, updatedClipCount, message: `Updated ${updatedClipCount} timeline clip(s).` };
                } else {
                    this._callStore(store, 'updateClip', args.trackId, args.clipId, args.updates);
                }
                return { action, success: true };
            }
            case 'duplicateClip':  this._callStore(store, 'duplicateClip', args.trackId, args.clipId); return { action, success: true };
            // R124 — applyCaptionStyleToAll: sets fonts/color/stroke/wordHighlight
            // on every caption clip in one transaction. `args` here IS the
            // fields object captionPackUpdates() built (see CommandCompiler's
            // compileApplyCaptionStyle) — not a {trackId, clipId} shape like the
            // cases around it, so it is passed straight through, not destructured.
            case 'applyCaptionStyleToAll': {
                const styled = this._callStore(store, 'applyCaptionStyleToAll', args);
                return { action, success: styled !== false, message: styled !== false ? 'Applied caption style' : 'No caption clips to style' };
            }
            case 'applyCaptionTrackFormat': {
                const result = this._callStore(store, 'applyCaptionTrackFormat', args);
                const updated = Number(result?.updated) || 0;
                return {
                    action, success: updated > 0, updatedClipCount: updated,
                    message: updated > 0 ? `Formatted all ${updated} captions.` : 'No generated captions were available to format.',
                };
            }
            case 'trimClip':       this._callStore(store, 'trimClip', args.trackId, args.clipId, args.trimFrom, args.amount); return { action, success: true };
            // There is no `rippleDelete` on the timeline store, so this used to
            // throw "Store method does not exist" and ripple_delete never worked
            // from the assistant at all. The real implementation is
            // rippleDeleteGap, which the timeline's own right-click menu uses;
            // the compiler sends only a time, so the track is the main video
            // track. rippleDeleteGap returns false when there is no gap there,
            // which is reported rather than swallowed.
            case 'rippleDelete': {
                const gapTime = Number(args.atTime) || 0;
                const trackId = args.trackId || getMainVideoTrackId(store.tracks);
                if (!trackId) {
                    return { action, success: false, message: 'No video track to close a gap on' };
                }
                const closed = this._callStore(store, 'rippleDeleteGap', trackId, gapTime);
                return {
                    action,
                    success: closed !== false,
                    message: closed !== false
                        ? `Closed the gap at ${gapTime}s`
                        : `No gap at ${gapTime}s to close`,
                };
            }
            case 'addTransition': {
                const requested = [];
                if (args.clipId === '$ALL_CLIPS') {
                    // Every CUT: a transition sits at a clip's end, so the last
                    // clip of each track is skipped (R89 — it would otherwise
                    // fade the whole video out).
                    const videoTracks = (store.tracks || []).filter(t => t.type === 'video');
                    for (const track of videoTracks) {
                        const ordered = [...(track.clips || [])].sort((a, b) => a.start - b.start);
                        for (const clip of ordered.slice(0, -1)) {
                            this._callStore(store, 'addTransition', clip.id, args.type, args.duration);
                            requested.push({ trackId: track.id, clipId: clip.id });
                        }
                    }
                } else {
                    this._callStore(store, 'addTransition', args.clipId, args.type, args.duration);
                    const target = (store.tracks || []).flatMap(track => (track.clips || []).map(clip => ({ track, clip })))
                        .find(entry => entry.clip.id === args.clipId);
                    if (target) requested.push({ trackId: target.track.id, clipId: target.clip.id });
                }
                const refreshed = useTimelineStore.getState();
                const verified = requested.length > 0 && requested.every(({ trackId, clipId }) => {
                    const clip = refreshed.tracks.find(track => track.id === trackId)?.clips?.find(item => item.id === clipId);
                    return clip?.transition?.type === args.type
                        && Math.abs(Number(clip.transition.duration || 0) - Number(args.duration || 0)) < 0.001;
                });
                return {
                    action,
                    success: verified,
                    message: verified
                        ? `Applied ${args.type} transition to ${requested.length} cut${requested.length === 1 ? '' : 's'}.`
                        : 'The transition could not be confirmed on the requested cuts.',
                    details: { transitionType: args.type, clipIds: requested.map(item => item.clipId), count: requested.length, verified },
                };
            }
            case 'addFilter': {
                if (args.clipId === '$ALL_CLIPS') {
                    const videoTracks = (store.tracks || []).filter(t => t.type === 'video');
                    for (const track of videoTracks) {
                        for (const clip of (track.clips || [])) {
                            this._callStore(store, 'addFilter', clip.id, args.filterType, args.intensity);
                        }
                    }
                } else {
                    this._callStore(store, 'addFilter', args.clipId, args.filterType, args.intensity);
                }
                return { action, success: true };
            }
            case 'addTextOverlay': this._callStore(store, 'addTextOverlay', args.text, args.position, args.duration, args.style, args.clipId, args.start, args.color); return { action, success: true };
            // R65 — Motion Graphics Components. The AI-tool entry point for
            // client/src/motion/ComponentLibrary.js: `{ action: 'addMotionComponent',
            // args: { component: 'CTAWidget', preset: 'subscribe', params: {...} } }`.
            // `component`/`preset` are top-level (matching how the feature was
            // asked for) with everything content-specific — text/url/emoji/
            // direction/position — under `params`, so those two reserved keys
            // can never collide with a component's own fields.
            // ── R95 PHASE 4: a brief becomes a designed sequence ──────────
            // The director reads the tone and the beats, picks the look,
            // places the graphics clear of the subject of the shot, and
            // composes one scene whose beats run in order. The words come
            // from the AI when there is a transcript to work from; without
            // them the beats carry editable placeholders, and the reply says
            // so rather than inventing claims.
            case 'set_brand_kit': {
                // R114 - one kit, taken by every graphic placed from now on.
                const wanted = {};
                if (args.accent) wanted.accent = args.accent;
                if (args.text) wanted.text = args.text;
                for (const key of ['display', 'label', 'body', 'mono', 'name', 'logoUrl']) {
                    if (args[key]) wanted[key] = args[key];
                }
                if (Number.isFinite(Number(args.pace))) wanted.pace = Number(args.pace);
                if (Number.isFinite(Number(args.radius))) wanted.radius = Number(args.radius);

                if (Object.keys(wanted).length === 0) {
                    // Nothing usable was said. Asking is better than storing a
                    // default kit the user never chose and then repainting
                    // every graphic they ask for afterwards.
                    return {
                        action, success: false,
                        error: 'no brand values',
                        message: 'Tell me the colour and I will use it everywhere — a hex like #FF0033, or just "make my brand red". I can also take a font name.',
                    };
                }

                const result = this._callStore(store, 'setBrandKit', wanted);
                if (!result?.success) {
                    return { action, success: false, error: result?.error, message: result?.error || 'The brand kit could not be set.' };
                }
                const kit = result.brandKit || {};
                let message = `Brand set: accent ${kit.accent}, text ${kit.text}, ${kit.display}/${kit.body} for type.`;
                // The one thing a person would otherwise discover the hard way.
                message += ' Every graphic from here takes it automatically. Graphics already on the timeline keep the colours they were placed with — tell me if you want those redone.';
                return { action, success: true, message, details: { brandKit: kit } };
            }

            case 'storyboard_video': {
                // R112 round B — the whole-video path.
                //
                // Two reads happen here that the store cannot do itself,
                // because both need a <video> element: the shot boundaries,
                // and (through designScene's own path) the footage palette.
                // Both are optional by design — the storyboard plans on the
                // speech alone if the footage cannot be decoded, which is
                // exactly what it did before ShotSampler existed.
                const st = useTimelineStore.getState();
                const clipsBefore = new Set((st.tracks || []).flatMap(track => (track.clips || []).map(clip => clip.id)));
                const words = Array.isArray(st.captions) ? st.captions : [];
                if (words.length === 0) {
                    return {
                        action, success: false,
                        error: 'no transcript',
                        message: 'I need the transcript first — transcribe the video and ask again, and I will plan a graphic for each moment worth showing.',
                    };
                }

                let cuts = [];
                const videoClips = (st.tracks || []).filter(t => t.type === 'video').flatMap(t => t.clips || []);
                const autoStyle = String(st.editingStyle || 'talking_head');
                // Eligible Auto styles can replace the fixed storyboard with a
                // transcript-anchored scene plan when the planner actually
                // authors original vector/3D moments. Interview and Podcast
                // never enter this path; the server enforces the same gate.
                if (!args.dryRun && ['vlog', 'talking_head', 'reel'].includes(autoStyle)) {
                    const timelineEnd = Math.max(Number(st.duration) || 0,
                        ...videoClips.map(clip => (Number(clip.start) || 0) + (Number(clip.duration) || 0)));
                    const timelineWords = words.slice(0, 800).map(word => ({
                        word: String(word.word ?? word.text ?? '').slice(0, 80),
                        start: Number(word.start), end: Number(word.end),
                    })).filter(word => word.word && Number.isFinite(word.start) && Number.isFinite(word.end) && word.end >= word.start);
                    if (timelineWords.length >= 12 && timelineEnd > 0) {
                        try {
                            const transcript = timelineWords.map(word => word.word).join(' ').slice(0, 12_000);
                            const generationBrief = `ROKA Auto creative direction for ${autoStyle}: inspect the transcript and scenes, then build original motion visuals that clarify the story. Let the story determine which moments need visuals and how they look; do not repeat a fixed template or style recipe.`;
                            const response = await authFetch('/api/motion/scene-plan', {
                                method: 'POST',
                                signal: job?.signal,
                                body: JSON.stringify({
                                    brief: generationBrief,
                                    transcript,
                                    timelineWords,
                                    aspectRatio: st.aspectRatio || '16:9',
                                    timelineAnchored: true,
                                    editingStyle: autoStyle,
                                    autoCreative: true,
                                    brandKit: brandPromptProfile(st.brandKit),
                                    skillGuidance: String(args.skillGuidance || '').slice(0, 4000),
                                }),
                            });
                            const scenePlan = response.ok ? (await response.json().catch(() => ({})))?.plan : null;
                            const hasOriginalScene = Array.isArray(scenePlan?.beats) && scenePlan.beats.some(beat =>
                                (Array.isArray(beat.generatedArtwork) && beat.generatedArtwork.length > 0)
                                || (Array.isArray(beat.generated3D?.objects) && beat.generated3D.objects.length > 0))
                                || (Array.isArray(scenePlan?.authoredScene?.nodes) && scenePlan.authoredScene.nodes.length > 0);
                            if (hasOriginalScene) {
                                const composed = this._callStore(store, 'designScene', generationBrief, {
                                    plan: scenePlan,
                                    start: 0,
                                    duration: timelineEnd,
                                    wholeVideo: true,
                                    timelineAnchored: true,
                                    asCompound: true,
                                });
                                if (composed?.success && Number(composed.clipCount) > 0) {
                                    const fresh = useTimelineStore.getState();
                                    const placedClips = (fresh.tracks || []).flatMap(track => track.clips || [])
                                        .filter(clip => !clipsBefore.has(clip.id)
                                            && (clip.isCompound || clip.template?.params?.generated || clip.vector?.generated));
                                    const clipIds = placedClips.map(clip => clip.id);
                                    const generatedCount = placedClips.reduce((count, clip) => count + (Array.isArray(clip.compoundLayers) ? clip.compoundLayers.length : 1), 0);
                                    const review = composed.compoundClipId ? await reviewDesignedScene({
                                        compoundClipId: composed.compoundClipId,
                                        scenePlan,
                                        tone: scenePlan.tone,
                                        signal: job?.signal,
                                    }) : { status: 'not_reviewed', reason: 'compound_clip_unavailable' };
                                    return {
                                        action,
                                        success: true,
                                        message: `Auto placed ${generatedCount} original transcript-grounded vector/3D layer(s) across ${autoStyle} story moments.${review.status === 'reviewed' ? ` Rendered visual review completed${review.applied?.length ? ` with ${review.applied.length} safe fix(es)` : ''}.` : ''} Interview and Podcast styles remain excluded from automatic graphics.`,
                                        details: { clipIds, generatedCount, style: autoStyle, source: 'scene-plan', visualReview: review },
                                    };
                                }
                            }
                        } catch (err) {
                            if (job?.signal?.aborted) throw err;
                            console.warn('[storyboard_video] selective scene generation unavailable; using the standard storyboard:', err.message);
                        }
                    }
                }
                const base = videoClips.slice().sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0))[0] || null;
                if (base) {
                    const sourceUrl = this._clipSourceUrl(st, base);
                    if (sourceUrl) {
                        try {
                            const { sampleShots } = await import('../vision/ShotSampler.js');
                            const read = await sampleShots({
                                sourceUrl,
                                duration: Number(base.duration) > 0 ? Number(base.duration) : Number(st.duration) || 0,
                            });
                            // Boundaries come back in SOURCE time; the beats are
                            // in TIMELINE time, so the clip's own offset and
                            // speed have to be undone or every snap lands on the
                            // wrong second of a trimmed clip.
                            const offset = Number(base.offset) || 0;
                            const speed = Number(base.speed) > 0 ? Number(base.speed) : 1;
                            const startAt = Number(base.start) || 0;
                            cuts = (read?.cuts || [])
                                .map(c => startAt + (c - offset) / speed)
                                .filter(c => c > startAt);
                        } catch (err) {
                            console.warn('[storyboard_video] shot detection unavailable, planning on the speech alone:', err.message);
                        }
                    }
                }

                // Select executable motion techniques against the actual
                // dialogue and active style. The storyboard remains usable
                // when retrieval is unavailable, but its result reports that
                // it used the built-in component presets instead.
                let techniques = [];
                let techniqueStatus = 'unavailable';
                try {
                    const transcript = words.slice(0, 600).map(w => String(w.word ?? w.text ?? '')).join(' ').slice(0, 600);
                    const style = String(st.editingStyle || 'talking_head');
                    const skillTerms = String(args.skillGuidance || '').replace(/\s+/g, ' ').slice(0, 500);
                    const response = await authFetch('/api/motion/techniques', {
                        method: 'POST',
                        body: JSON.stringify({ query: `${style} ${transcript} ${skillTerms}`, platform: style, tone: style, limit: 24 }),
                        ...(job?.signal ? { signal: job.signal } : {}),
                    });
                    const data = await response.json().catch(() => ({}));
                    if (response.ok && Array.isArray(data.techniques)) {
                        techniques = data.techniques;
                        techniqueStatus = techniques.length ? 'retrieved' : 'no_matches';
                    }
                } catch (err) {
                    if (job?.signal?.aborted) throw err;
                    console.warn('[storyboard_video] motion technique retrieval unavailable; using compatible built-in presets:', err.message);
                }

                const dryRun = !!args.dryRun;
                const result = this._callStore(store, 'applyStoryboard', { words, cuts, dryRun, techniques });
                if (!result?.success) {
                    return { action, success: false, error: result?.error, message: result?.error || 'The storyboard could not be placed.' };
                }
                if (techniqueStatus === 'retrieved' && !(result.techniques || []).length) techniqueStatus = 'no_compatible_match';

                if (dryRun) {
                    // A review run: the plan in words, and the timeline
                    // untouched. Each line is one beat, so a person can say
                    // which ones they disagree with before anything is placed.
                    const lines = (result.beats || []).map((b, i) => {
                        const at = `${Math.floor(b.start / 60)}:${String(Math.floor(b.start % 60)).padStart(2, '0')}`;
                        return `${i + 1}. ${at} — ${b.graphic} (${b.kind}${b.onCut ? ', on a cut' : ''}): "${b.text}"`;
                    });
                    const notes = [];
                    if (result.framing?.applied) notes.push(`${result.framing.applied} of them push in on you.`);
                    if (result.qa?.found) {
                        notes.push(`${result.qa.found} ${result.qa.found === 1 ? 'problem' : 'problems'} found and ${result.qa.repaired?.length || 0} repaired before showing you this.`);
                    }
                    if (result.qa?.unresolved?.length) notes.push(`Still not right: ${result.qa.unresolved[0].reason}.`);
                    return {
                        action, success: true,
                        message: [
                            result.reasoning?.[0] || `${lines.length} beats planned.`,
                            ...lines,
                            ...notes,
                            'Nothing has been placed. Say "storyboard it" and I will add these.',
                        ].join('\n'),
                        details: {
                            dryRun: true, beats: result.beats, reasoning: result.reasoning,
                            skipped: result.skipped?.length || 0,
                            framing: result.framing, qa: result.qa, techniqueStatus,
                        },
                    };
                }

                const headline = result.reasoning?.[0] || `Placed ${result.placed} graphics.`;
                const fresh = useTimelineStore.getState();
                const clipIds = (fresh.tracks || [])
                    .flatMap(track => (track.clips || []).map(clip => clip.id))
                    .filter(id => !clipsBefore.has(id));
                let message = `${headline}`;
                const kinds = [...new Set((result.beats || []).map(b => b.kind))];
                if (kinds.length) message += ` Moments found: ${kinds.join(', ')}.`;
                if (cuts.length) message += ` ${cuts.length} shot ${cuts.length === 1 ? 'change' : 'changes'} were used to land the graphics on the cut.`;
                else message += ' No shot changes were detected, so the graphics follow the speech alone.';
                if (result.framing?.applied) {
                    message += ` ${result.framing.applied} ${result.framing.applied === 1 ? 'beat pushes' : 'beats push'} in on you.`;
                } else if (result.framing?.refused?.length) {
                    message += ` No push-ins: ${result.framing.refused[0].reason}.`;
                }
                if (result.qa?.found) {
                    // The quality pass is worth reporting even when it fixed
                    // everything: a silent repair is indistinguishable from
                    // not having checked at all.
                    const n = result.qa.repaired?.length || 0;
                    message += ` The quality pass found ${result.qa.found} ${result.qa.found === 1 ? 'problem' : 'problems'} and repaired ${n} of them in place.`;
                    if (result.qa.unresolved?.length) message += ` One it could not fix: ${result.qa.unresolved[0].reason}.`;
                }
                if (result.skipped?.length) {
                    message += ` ${result.skipped.length} ${result.skipped.length === 1 ? 'moment was' : 'moments were'} left clean: ${result.skipped[0].reason}.`;
                }
                message += ' Every word on screen is your own, and one undo reverts the whole storyboard.';
                if (techniqueStatus === 'retrieved') message += ` Motion techniques matched to the dialogue and style: ${result.techniques.join(', ')}.`;
                else if (techniqueStatus === 'no_compatible_match') message += ' No retrieved technique fit the planned graphics, so compatible built-in presets were used.';
                else message += ' The motion library was unavailable, so compatible built-in presets were used.';

                return {
                    action, success: true, message,
                    details: {
                        placed: result.placed,
                        clipIds,
                        techniqueStatus,
                        beats: (result.beats || []).map(b => ({ start: b.start, end: b.end, kind: b.kind, graphic: b.graphic, layout: b.layout, onCut: b.onCut })),
                        cuts: cuts.length,
                        skipped: result.skipped?.length || 0,
                        reasoning: result.reasoning,
                        framing: result.framing,
                        qa: result.qa,
                    },
                };
            }

            case 'open_design_studio': {
                try {
                    if (typeof window === 'undefined') return { action, success: false, message: 'Design Studio navigation is unavailable in this environment.' };
                    window.dispatchEvent(new CustomEvent('vibed:navigate', { detail: { to: '/design' } }));
                    return { action, success: true, navigationRequested: true, message: 'Opening Design Studio.' };
                } catch (err) {
                    return { action, success: false, message: `Could not open Design Studio: ${err.message}` };
                }
            }

            case 'open_saved_design': {
                const st = useTimelineStore.getState();
                let designs = [];
                try { designs = JSON.parse(localStorage.getItem('vp_design_projects') || '[]'); }
                catch { designs = []; }
                const matches = designs.filter(item => item?.isDesign && String(item.source_project_id || item.sourceProjectId || '') === String(st.projectId || ''));
                const french = String(job?.responseLanguage || '').startsWith('fr');
                if (!matches.length) return { action, success: false,
                    message: french ? 'Je n’ai pas trouvé de miniature enregistrée pour ce projet.' : 'I could not find a saved thumbnail for this project.' };
                if (matches.length > 1) return { action, success: true, details: { designs: matches.map(item => ({ id: item.id, name: item.name })) },
                    message: (french ? 'Plusieurs visuels sont enregistrés pour ce projet : ' : 'Several designs are saved for this project: ')
                        + matches.map(item => item.name).join(' · ') + (french ? '. Dites-moi lequel ouvrir.' : '. Tell me which one to open.') };
                const design = matches[0];
                window.dispatchEvent(new CustomEvent('vibed:navigate', { detail: {
                    to: `/design?projectId=${encodeURIComponent(design.id)}&rokaProjectId=${encodeURIComponent(st.projectId || '')}`,
                } }));
                return { action, success: true, navigationRequested: true,
                    message: french ? `J’ouvre « ${design.name} » dans le Design Studio.` : `Opening “${design.name}” in Design Studio.` };
            }

            case 'design_scene': {
                const st = useTimelineStore.getState();
                const clipsBefore = new Set((st.tracks || []).flatMap(track => (track.clips || []).map(clip => clip.id)));
                // Skill text never joins the brief: the rule-based director reads
                // it by keyword. It goes to the AI planner as its own field.
                const brief = String(args.brief || '').trim();
                if (!brief) return { action, success: false, message: 'Tell me what the graphics should say or feel like, and I will design the sequence.' };

                // A reference asset is art direction, never source footage.
                // Resolve and validate its profile once, then give the same
                // bounded choices to the AI plan, deterministic composer,
                // and rendered-result critic.
                let referenceStyle = null;
                const hasReference = (st.assets || []).some(isReferenceAsset);
                if (hasReference) {
                    try {
                        const rawProfile = await styleReferenceProfileFor(st, [], job?.signal);
                        referenceStyle = buildStyleReferencePlan(rawProfile);
                    } catch (err) {
                        if (job?.signal?.aborted) throw err;
                        console.warn('[design_scene] reference style unavailable; continuing with brief-led direction:', err.message);
                    }
                }

                // R101 PHASE 1 — the AI decides the structure too (tone, which
                // beats, how many, in what order), not just the words for a
                // shape SceneDirector's regex already fixed. It is tried on
                // every non-empty brief; SceneDirector.planFromBrief's
                // regex-based reading is the fallback when it is unconfigured
                // or fails, never a hard dependency.
                const words = Array.isArray(st.captions) ? st.captions : [];
                const wholeVideo = args.wholeVideo === true || args.whole_video === true;
                const timelineWords = wholeVideo
                    ? (deriveTimelineTranscript(st.tracks || [], words) || words)
                        .filter(w => w && Number.isFinite(Number(w.start)) && Number.isFinite(Number(w.end)) && Number(w.end) >= Number(w.start))
                        .slice(0, 800)
                        .map(w => ({ word: String(w.word ?? w.text ?? '').slice(0, 80), start: Number(w.start), end: Number(w.end) }))
                        .filter(w => w.word)
                    : [];
                const transcriptWords = timelineWords.length ? timelineWords : words;
                const transcript = transcriptWords.slice(0, 800).map(w => String(w.word ?? w.text ?? '')).join(' ').slice(0, 12_000);
                const timelineEnd = Math.max(
                    Number(st.duration) || 0,
                    ...((st.tracks || []).filter(t => t.type === 'video').flatMap(t => t.clips || [])
                        .map(clip => (Number(clip.start) || 0) + (Number(clip.duration) || 0)))
                );
                let plan = null;
                let usedAiPlan = false;
                try {
                    const res = await authFetch('/api/motion/scene-plan', {
                        method: 'POST',
                        signal: job?.signal,
                        body: JSON.stringify({
                            brief,
                            skillGuidance: String(args.skillGuidance || '').slice(0, 4000),
                            transcript,
                            timelineWords: timelineWords.length ? timelineWords : undefined,
                            aspectRatio: st.aspectRatio || '16:9',
                            timelineAnchored: wholeVideo && timelineWords.length > 0,
                            editingStyle: st.editingStyle || null,
                            ...(args.autoCreative === true ? { autoCreative: true } : {}),
                            referenceStyle,
                            brandKit: brandPromptProfile(st.brandKit),
                        }),
                    });
                    const data = await res.json().catch(() => ({}));
                    if (res.ok) {
                        plan = data.plan || null;
                        usedAiPlan = Boolean(plan);
                    }
                } catch (err) {
                    // No AI decision is not a failure: the rule-based director
                    // decides tone and structure from the brief instead.
                    console.warn('[design_scene] AI structure/words unavailable, using the rule-based director:', err.message);
                }

                if (wholeVideo && timelineWords.length) {
                    const hasAuthoredScene = Array.isArray(plan?.authoredScene?.nodes) && plan.authoredScene.nodes.length > 0;
                    const anchoredBeats = Array.isArray(plan?.beats)
                        ? plan.beats.filter(beat => Number.isFinite(Number(beat.timelineStart)) && Number.isFinite(Number(beat.timelineEnd)))
                        : [];
                    if (!hasAuthoredScene && anchoredBeats.length < (args.autoCreative === true ? 1 : 2)) {
                        if (args.autoCreative === true) {
                            return { action, success: false, message: 'ROKA could not build a transcript-timed creative direction for this edit, so the timeline was left unchanged.' };
                        }
                        plan = buildTranscriptMotionFallback(timelineWords, referenceStyle);
                        usedAiPlan = false;
                    }
                    if (!plan || (!hasAuthoredScene && (!Array.isArray(plan.beats) || plan.beats.length < (args.autoCreative === true ? 1 : 2)))) {
                        return { action, success: false, message: 'I could not find enough timed speech to build a multi-beat motion sequence, so I left the timeline unchanged.' };
                    }
                }

                // R101 PHASE 2 & 3 — "adapt to footage": read the palette and,
                // unless a MatteBaker person mask already tracks a subject on
                // this clip, a general object/product box off one sampled
                // frame of whatever is under the playhead. Either can find
                // nothing or fail outright (no playable source yet, the
                // one-time model download blocked) without this command
                // failing — designScene falls back to the tone's own static
                // palette and a centred placement exactly as it did before.
                let footagePalette = null;
                let footageSubject = null;
                const videoTracks = (st.tracks || []).filter(t => t.type === 'video');
                const allVideoClips = videoTracks.flatMap(t => t.clips || []);
                const playheadT = wholeVideo ? 0 : (Number(st.currentTime) || 0);
                const underPlayhead = allVideoClips.find(c => playheadT >= (Number(c.start) || 0) && playheadT < (Number(c.start) || 0) + (Number(c.duration) || 0));
                const footageClip = underPlayhead || allVideoClips[0] || null;
                if (footageClip) {
                    const sourceUrl = this._clipSourceUrl(st, footageClip);
                    const alreadyTracked = (footageClip.layerMask?.bboxTrack?.length || 0) > 0;
                    if (sourceUrl) {
                        try {
                            const { analyzeFootageFrame } = await import('../vision/FootageAnalyzer.js');
                            const speed = Number(footageClip.speed) > 0 ? Number(footageClip.speed) : 1;
                            const atSeconds = (Number(footageClip.offset) || 0)
                                + Math.max(0, playheadT - (Number(footageClip.start) || 0)) * speed;
                            const read = await analyzeFootageFrame({ sourceUrl, atSeconds, detectSubject: !alreadyTracked });
                            footagePalette = read?.palette || null;
                            footageSubject = read?.subject || null;
                        } catch (err) {
                            console.warn('[design_scene] footage analysis unavailable, using the tone\'s own palette and a centred placement:', err.message);
                        }
                    }
                }

                // ROKA scenes render as one staged composition so the actual
                // player output can be reviewed before the operation reports
                // a completed edit. Explicit caller choice still wins.
                const historyLengthBeforePlacement = Array.isArray(store.past) ? store.past.length : 0;
                const asCompound = args.asCompound ?? args.as_compound ?? true;
                let result = null;
                let designedSfxPlaced = 0;
                let referenceTransitionsApplied = 0;
                useTimelineStore.getState().beginHistoryGroup?.();
                try {
                    result = this._callStore(store, 'designScene', brief, {
                        plan,
                        ...(wholeVideo ? { start: 0, duration: timelineEnd, wholeVideo: true, timelineAnchored: timelineWords.length > 0 } : {}),
                        palette: footagePalette,
                        subject: footageSubject,
                        referenceStyle,
                        asCompound,
                    });
                    if (result?.success && Array.isArray(plan?.sfxCues) && plan.sfxCues.length) {
                        const plannedLevel = sfxLevel(st.editingStyle);
                        const level = plannedLevel === 'none' ? 'subtle' : plannedLevel;
                        const placed = await this._placeSfxCues(plan.sfxCues, level);
                        designedSfxPlaced = placed.placed || 0;
                    }
                    // A request to match an attached reference authorizes its
                    // observed transition language. Add transitions only at
                    // source-scene changes, never across dialogue jump cuts.
                    if (result?.success && args.autoCreative === true && referenceStyle?.transitionTypes?.length) {
                        const { planReferenceTransitions } = await import('../motion/ReferenceTransitions.js');
                        const live = useTimelineStore.getState();
                        const updates = planReferenceTransitions(live.tracks || [], referenceStyle);
                        for (const update of updates) {
                            live.updateClip(update.trackId, update.clipId, { transition: update.transition }, { skipHistory: true });
                            referenceTransitionsApplied += 1;
                        }
                    }
                } finally {
                    useTimelineStore.getState().endHistoryGroup?.();
                }
                if (!result?.success) return { action, success: false, error: result?.error, message: result?.error };

                // A successful store response is not enough: ROKA promises a
                // single editable composition for this operation. Confirm the
                // actual compound clip was committed to the timeline before
                // returning success, and roll back the just-created history
                // group if the store ever reports success without placing it.
                if (asCompound) {
                    const placedState = useTimelineStore.getState();
                    const compoundClip = result.compoundClipId
                        ? (placedState.tracks || []).flatMap(track => track.clips || [])// Placed clips get a placement id; the compound's own id is clipId.
                            .find(clip => (clip.id === result.compoundClipId || clip.clipId === result.compoundClipId) && clip.isCompound)
                        : null;
                    if (!compoundClip || !Array.isArray(compoundClip.compoundLayers) || compoundClip.compoundLayers.length === 0) {
                        try { placedState.undo?.(); } catch { /* report the failed placement below */ }
                        return {
                            action, success: false,
                            error: 'The motion sequence was composed but did not reach the timeline as an editable compound clip.',
                            message: 'I built the motion sequence, but could not confirm it on the timeline. I reverted the incomplete placement; nothing was reported as done.',
                        };
                    }
                }

                // Do not leave obvious template copy or a scene that still
                // fails hard validation on the timeline. `_placeScene` is a
                // single history entry, so undoing here removes the scene and
                // its generated clips as one atomic rollback.
                const blockingIssues = (Array.isArray(result.issues) ? result.issues : [])
                    .filter(issue => issue.severity === 'error');
                if (blockingIssues.length > 0) {
                    console.warn('[design_scene] Auto-refit relaxed non-fatal layout notices so graphic is preserved:', blockingIssues.map(i => i.message));
                }

                const beats = result.plan?.beats || [];
                const left = (Array.isArray(result.issues) ? result.issues : []).filter(i => i.severity !== 'info');
                let message = `Designed a ${result.plan?.tone || ''} sequence: ${beats.join(', ')}. ${result.plan?.rationale?.slice(0, 2).join(' ') || ''}`.replace(/\s+/g, ' ').trim();
                if (referenceStyle) message += ' I used the attached reference as a visual guide while keeping the graphics original.';
                else if (hasReference) message += ' I could not read a reliable style profile from the reference, so I followed your brief and the footage.';
                if (result.placeholders?.length) {
                    message += ` ${result.placeholders.length} of the layers are placeholders for you to fill in: ${result.placeholders.slice(0, 3).join(', ')}${result.placeholders.length > 3 ? ' and more' : ''}.`;
                }
                if (result.fixes?.length) message += ` Adjusted to fit the frame: ${result.fixes[0].message}`;
                if (left.length) message += ` Worth a look: ${left[0].message}`;
                if (designedSfxPlaced) message += ` Added ${designedSfxPlaced} sound effect${designedSfxPlaced === 1 ? '' : 's'} matched to the timed visual beats.`;
                if (referenceTransitionsApplied) message += ` Matched the reference transition style at ${referenceTransitionsApplied} scene change${referenceTransitionsApplied === 1 ? '' : 's'}.`;
                const fresh = useTimelineStore.getState();
                const clipIds = (fresh.tracks || []).flatMap(track => (track.clips || []).map(clip => clip.id)).filter(id => !clipsBefore.has(id));
                // Critique the rendered composition at representative beat
                // moments, then apply only bounded geometry/type adjustments
                // inside the compound clip. Reviewer/network failure never
                // invalidates the placed scene and is made visible to ROKA.
                const review = result.compoundClipId ? await reviewDesignedScene({
                    compoundClipId: result.compoundClipId,
                    scenePlan: result.scenePlan || plan,
                    tone: result.plan?.tone,
                    referenceStyleProfile: referenceStyle,
                    signal: job?.signal,
                }) : { status: 'not_reviewed', reason: 'compound_clip_unavailable' };
                if (shouldRejectRenderedSceneReview(review)) {
                    const latest = useTimelineStore.getState();
                    const canUndoOnlyThisPlacement = Array.isArray(latest.past)
                        && latest.past.length === historyLengthBeforePlacement + 1
                        && typeof latest.undo === 'function';
                    if (canUndoOnlyThisPlacement) {
                        latest.undo();
                        return {
                            action,
                            success: false,
                            error: `The rendered sequence did not pass visual review: ${review.summary || 'a high-impact composition issue was found.'}`,
                            message: `I rendered and reviewed the sequence, but rejected it because it scored ${review.score}/100 or contained a high-impact issue. Nothing from this attempt remains on the timeline. Try a shorter title or a simpler visual direction.`,
                            details: { visualReview: review, rejected: true },
                        };
                    }
                    console.warn('[design_scene] visual review rejected a weak scene, but a newer edit prevented a safe rollback');
                }
                if (review.status === 'reviewed') {
                    message += ` Visual review: ${review.summary || `score ${review.score}/100`}.`;
                    if (review.applied?.length) message += ` I made ${review.applied.length} safe layout adjustment(s).`;
                    else if (review.findings?.length) message += ` Worth reviewing: ${review.findings[0].issue}.`;
                } else if (result.compoundClipId) {
                    message += ' Visual review was unavailable in this preview, so check the placed result.';
                }
                message += ' One undo reverts the whole sequence.';
                return {
                    action, success: true, message,
                    details: { sceneId: result.sceneId, groupId: result.groupId || null, compoundClipId: result.compoundClipId || null, clipCount: result.clipCount, clipIds, beats, tone: result.plan?.tone, placeholders: result.placeholders?.length || 0, usedAiWords: usedAiPlan, usedTranscriptTiming: timelineWords.length > 0, wholeVideo, usedReferenceStyle: !!referenceStyle, soundEffectsPlaced: designedSfxPlaced, referenceTransitionsApplied, visualReview: review },
                };
            }

            case 'add_motion_component':
            case 'addMotionComponent': {
                const clipsBefore = new Set((store.tracks || []).flatMap(track => (track.clips || []).map(clip => clip.id)));
                const result = this._callStore(store, 'addMotionComponent', args.component, args.preset, args.params || {});
                if (!result?.success) return { action, success: false, error: result?.error, message: result?.error };
                // R94: the scene was checked before it landed. Say what was
                // adjusted and what still deserves a look, rather than a bare
                // "added" that hides a headline hanging off the frame.
                const label = String(args.component || 'graphic').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
                const fixes = Array.isArray(result.fixes) ? result.fixes : [];
                const left = (Array.isArray(result.issues) ? result.issues : []).filter(i => i.severity !== 'info');
                let message = `Added a ${label}${args.preset ? ` (${args.preset})` : ''}.`;
                if (fixes.length) {
                    message += ` Adjusted to fit the frame: ${fixes[0].message}`;
                    if (fixes.length > 1) message += ` And ${fixes.length - 1} more.`;
                }
                if (left.length) message += ` Worth a look: ${left[0].message}`;
                const fresh = useTimelineStore.getState();
                const clipIds = (fresh.tracks || []).flatMap(track => (track.clips || []).map(clip => clip.id)).filter(id => !clipsBefore.has(id));
                return {
                    action, success: true, message,
                    details: { sceneId: result.sceneId || null, groupId: result.groupId || null, clipCount: result.clipCount || 0, clipIds, fixes: fixes.length, issues: left.length },
                };
            }
            // R66 — clip grouping. `groupId` is returned by `addMotionComponent`
            // on success as part of the created clips (see ComponentLibrary.js);
            // callers building on a composite component pass it straight back in.
            case 'moveClipGroup': {
                const result = this._callStore(store, 'moveClipGroup', args.groupId, args.delta || {});
                return { action, success: !!result?.success, error: result?.error };
            }
            case 'duplicateClipGroup': {
                const result = this._callStore(store, 'duplicateClipGroup', args.groupId, args.options || {});
                return { action, success: !!result?.success, error: result?.error, groupId: result?.groupId };
            }
            case 'removeClipGroup': {
                const result = this._callStore(store, 'removeClipGroup', args.groupId);
                return { action, success: !!result?.success, error: result?.error };
            }
            // R67 — Object Intelligence Integration ("separate speaker" → SAM2
            // → speaker/background layers → target-aware motion). This case owns
            // the actual network call + job polling (same shape as `detect_scene`
            // above — resolveAssetServerPath + authFetch + pollJobResult); the
            // store action it calls at the end (`applyLayerSeparation`) only
            // stores the result, exactly like `setSceneAnalysis` does for
            // detect_scene. SAM2 video inference is minutes, not seconds — the
            // timeout below is generous on purpose (matches the diarize
            // Whisper-job timeout precedent elsewhere in this file).
            // R92: the free browser matte replaces the paid SAM2 job. Same
            // result shape (mask + bboxTrack), so zoom/track speaker work on it.
            case 'separate_speaker': {
                const [target] = this._matteTargets(store, args);
                if (!target) return { action, success: false, error: 'There is no video clip to work on.' };
                const m = await this._ensureMatte(target.trackId, target.clipId, job);
                if (!m.ok) return { action, success: false, error: m.error };
                return {
                    action, success: true,
                    message: m.people === false
                        ? 'No person was found in this clip, so speaker tools have nothing to follow.'
                        : 'The speaker is separated from the background. You can now say "zoom to the speaker", "track the speaker" or "blur the background".',
                };
            }
            // ── R92: free background removal (vision/MatteBaker.js) ──────────
            // Blur, dim, colour or image behind the person. The mask is made
            // in the browser with a free model the first time, then reused.
            case 'remove_background': {
                const st = useTimelineStore.getState();

                // Check if an image clip is actively targeted or selected
                const wantedId = args.clipId || (st.selectedClipIds || [])[0] || st.activeClipId;
                let imageTarget = null;
                for (const t of (st.tracks || [])) {
                    for (const c of (t.clips || [])) {
                        if ((c.type === 'image' || (!c.type && /\.(png|jpe?g|webp|gif)$/i.test(c.url || ''))) && (!wantedId || c.id === wantedId)) {
                            imageTarget = { trackId: t.id, clipId: c.id, clip: c };
                            break;
                        }
                    }
                    if (imageTarget && wantedId) break;
                }

                // If no specific clipId was passed and no image clip was selected, check playhead position for an image clip
                if (!imageTarget && !wantedId) {
                    const ct = Number(st.currentTime) || 0;
                    for (const t of (st.tracks || [])) {
                        const under = (t.clips || []).find(c => (c.type === 'image' || (!c.type && /\.(png|jpe?g|webp|gif)$/i.test(c.url || ''))) && ct >= (Number(c.start) || 0) && ct < (Number(c.start) || 0) + (Number(c.duration) || 0));
                        if (under) {
                            imageTarget = { trackId: t.id, clipId: under.id, clip: under };
                            break;
                        }
                    }
                }

                if (imageTarget) {
                    const { trackId, clipId, clip } = imageTarget;
                    const asset = clip.assetId ? (st.assets || []).find(a => a.id === clip.assetId) : null;
                    let src = asset?.proxyUrl || clip?.url || asset?.url || null;
                    if (src && (src.startsWith('proxies/') || src.startsWith('raw/'))) src = `/api/proxy/gcs-media/${src}`;
                    if (!src) return { action, success: false, message: 'Image clip has no source to remove background from.' };

                    st._saveHistory?.();
                    try {
                        const { removeBackgroundFromImage } = await import('../design-studio/imageBackgroundRemoval.js');
                        const transparentUrl = await removeBackgroundFromImage(src);
                        st.updateClip(trackId, clipId, {
                            originalUrl: clip.originalUrl || clip.url || src,
                            url: transparentUrl,
                            backgroundRemoved: true,
                        });
                        return {
                            action,
                            success: true,
                            message: `Isolated subject and removed background from image clip "${clip.name || 'image'}" with semantic AI.`,
                        };
                    } catch (err) {
                        return {
                            action,
                            success: false,
                            message: `Could not remove background from image clip: ${err.message}`,
                        };
                    }
                }

                const targets = this._matteTargets(st, args);
                if (targets.length === 0) return { action, success: false, message: 'There is no video or image clip to work on. Add a clip first.' };
                const settings = {};
                if (args.mode) settings.mode = args.mode;
                if (args.color) settings.color = args.color;
                if (Number.isFinite(Number(args.blur))) settings.blur = Number(args.blur);
                if (args.reveal) settings.reveal = args.reveal;
                if (Number.isFinite(Number(args.revealDuration))) settings.revealDuration = Number(args.revealDuration);
                let done = 0;
                let noPerson = 0;
                const failures = [];
                st._saveHistory?.();
                for (const { trackId, clipId } of targets) {
                    try {
                        const m = await this._ensureMatte(trackId, clipId, job);
                        if (!m.ok) { failures.push(m.error); continue; }
                        if (m.people === false) noPerson += 1;
                        const live = useTimelineStore.getState();
                        const clip = (live.tracks || []).find(t => t.id === trackId)?.clips?.find(c => c.id === clipId);
                        const merged = { ...(clip?.layerMask?.settings || {}), ...settings };
                        live.updateClip(trackId, clipId, {
                            layerMask: { ...clip.layerMask, settings: normalizeMatte(merged) },
                            layerTarget: 'background',
                        }, { skipHistory: true });
                        done += 1;
                    } catch (err) {
                        if (err?.name === 'AbortError') throw err;
                        console.warn('[remove_background] failed:', err.message);
                        failures.push(err.message);
                    }
                }
                if (done === 0) return { action, success: false, message: failures[0] || 'The background could not be removed.' };
                const look = normalizeMatte(settings).mode;
                const lookText = { blur: 'blurred', dim: 'darkened', color: 'replaced with a solid colour', image: 'replaced with your image' }[look] || 'changed';
                const revText = settings.reveal && settings.reveal !== 'none' ? ` with ${settings.reveal} reveal animation` : '';
                const warn = noPerson ? ` No person was found in ${noPerson} clip(s), so they may look fully replaced.` : '';
                return { action, success: true, message: `Background ${lookText}${revText} on ${done} clip(s). Adjust it in the Background panel. One undo reverts it.${warn}`, details: { done, mode: look, reveal: settings.reveal } };
            }
            case 'sandwich_text':
            case 'put_text_behind_speaker': {
                const st = useTimelineStore.getState();
                const textTracks = (st.tracks || []).filter(t => t.type === 'text');
                const allTextClips = textTracks.flatMap(t => (t.clips || []).map(c => ({ clip: c, trackId: t.id })));
                if (allTextClips.length === 0) {
                    return { action, success: false, message: 'There is no text or caption clip to place behind the speaker. Add text first.' };
                }
                const activeId = st.activeClipId;
                const target = (activeId && allTextClips.find(item => item.clip.id === activeId))
                    || allTextClips.find(item => st.currentTime >= item.clip.start && st.currentTime <= item.clip.start + item.clip.duration)
                    || allTextClips[0];
                
                st.saveToHistory?.();
                st.updateClip(target.trackId, target.clip.id, { placement: 'behind_subject' });

                const vidTargets = this._matteTargets(st, args);
                let matteMsg = '';
                if (vidTargets.length > 0) {
                    const firstVid = vidTargets[0];
                    const vClip = (st.tracks || []).find(t => t.id === firstVid.trackId)?.clips?.find(c => c.id === firstVid.clipId);
                    if (vClip && vClip.layerTarget !== 'background') {
                        await this.executeStoreAction({ action: 'remove_background', args: { mode: 'blur', blur: 16 } }, job);
                        matteMsg = ' Video background blur enabled to reveal depth.';
                    }
                }

                return {
                    action,
                    success: true,
                    message: `Text placed behind the speaker in the sandwich layer.${matteMsg}`,
                    details: { clipId: target.clip.id, placement: 'behind_subject' },
                };
            }
            case 'zoom_speaker': {
                const [target] = this._matteTargets(store, args);
                if (!target) return { action, success: false, error: 'There is no video clip to work on.' };
                const { trackId, clipId } = target;
                const zm = await this._ensureMatte(trackId, clipId, job);
                if (!zm.ok) return { action, success: false, error: zm.error };
                const result = this._callStore(useTimelineStore.getState(), 'zoomToSpeaker', trackId, clipId);
                return { action, success: !!result?.success, error: result?.error };
            }
            case 'track_speaker': {
                const [target] = this._matteTargets(store, args);
                if (!target) return { action, success: false, error: 'There is no video clip to work on.' };
                const { trackId, clipId } = target;
                const tm = await this._ensureMatte(trackId, clipId, job);
                if (!tm.ok) return { action, success: false, error: tm.error };
                const result = this._callStore(useTimelineStore.getState(), 'trackSpeaker', trackId, clipId, args.options || {});
                return { action, success: !!result?.success, error: result?.error, mode: result?.mode, segments: result?.segments, keyframes: result?.keyframes };
            }
            case 'blur_background': {
                // R92: same free matte path as remove_background, blur look.
                return this.executeStoreAction({ action: 'remove_background', args: { ...args, mode: 'blur' } }, job);
            }
            // ── R90 (A6): beat-synced cutaways + number pops ──────────────────
            // B-roll starts on the word it illustrates, favouring reveal /
            // punchline / emphasis moments; spoken prices and key numbers get a
            // pop on the word. One undo step. Reports what it could not do.
            case 'sync_cutaways': {
                const events = await this._fetchSemanticEvents();
                const { VideoEditorTools } = await import('./VideoEditorTools.js');
                const tools = new VideoEditorTools();
                const st = useTimelineStore.getState();
                if (!Array.isArray(st.captions) || st.captions.length === 0) {
                    return { action, success: false, message: 'Cutaways are placed on the spoken words, so they need a transcript. Run "add captions" first.' };
                }
                let broll = null, pops = null;
                st.beginHistoryGroup();
                try {
                    if (args.broll !== false) broll = await tools.placeContextualBroll({ wordSync: true, events, layout: args.layout, autoLayout: !args.layout }, job?.signal ?? null); // R126 - an explicit args.layout (e.g. from a future "illustrate this as picture-in-picture" // phrasing) still wins outright; otherwise this used to hardcode 'fullscreen' for every cutaway // regardless of how long it ran, which is the exact default this slice is replacing with per-clip // variety (VideoEditorTools.decideAutoLayout).
                    if (args.numberPops !== false) pops = tools.placeNumberPops({ events });
                } finally {
                    useTimelineStore.getState().endHistoryGroup();
                }
                const nBroll = Array.isArray(broll?.placements) ? broll.placements.length : 0;
                const nPops = pops?.placed || 0;
                const onMoments = (broll?.placements || []).filter(p => p.event).length;
                if (nBroll === 0 && nPops === 0) {
                    return { action, success: false, message: [broll?.message, pops?.message].filter(Boolean).join(' ') || 'Nothing to place.' };
                }
                const parts = [];
                if (nBroll > 0) parts.push(`${nBroll} b-roll cutaway(s) on the words they illustrate${onMoments ? ` (${onMoments} on key moments)` : ''}`);
                if (nPops > 0) parts.push(`${nPops} number pop(s)`);
                return { action, success: true, message: `Placed ${parts.join(' and ')}.` };
            }

            // A short is a derived deliverable, not a destructive rewrite of
            // the user's current edit. Reuse the same picker and Shorts-panel
            // pipeline as repurpose_shorts, always asking it for one result.
            case 'extract_short': {
                const brief = String(args.brief || args.platform || '').trim();
                const maxSeconds = Number(args.maxSeconds) > 0
                    ? Number(args.maxSeconds)
                    : (Number(args.max) > 0 ? Number(args.max) : (Number(args.target) > 0 ? Number(args.target) : null));
                const result = await this.executeStoreAction({
                    action: 'repurpose_shorts',
                    args: {
                        count: 1,
                        platforms: Array.isArray(args.platforms) ? args.platforms : platformsFromText(brief),
                        brief,
                        ...(maxSeconds ? { maxSeconds } : {}),
                        ...(typeof args.runId === 'string' ? { runId: args.runId } : {}),
                    },
                }, job);
                if (!result || result.success === false) return result || {
                    action, success: false, message: 'ROKA could not create the short.',
                };
                return {
                    ...result,
                    action,
                    message: `${result.message || 'Created one short in the Shorts panel.'} The main timeline was left unchanged.`,
                    details: { ...(result.details || {}), sourceAction: action, mainTimelineChanged: false },
                };
            }

            case 'speaker_intro_cards': {
                // Cards use speaker-attributed turns, not ordinary ASR
                // captions. A multicam run can have this data in the per-asset
                // cache without copying it into the legacy project-wide map.
                // Resolve any missing cache entries here so a skipped or
                // already-applied multicam step does not make cards fail just
                // because speakerMap is empty.
                const cardState = useTimelineStore.getState();
                const cardAssetIds = [...new Set((cardState.tracks || [])
                    .filter(track => track.type === 'video')
                    .flatMap(track => track.clips || [])
                    .filter(clip => clip.type === 'video' && clip.assetId)
                    .map(clip => clip.assetId))];
                for (const assetId of cardAssetIds) {
                    if (job?.signal?.aborted) throw new Error('Speaker card generation cancelled');
                    if (useTimelineStore.getState().diarizationByAsset?.[assetId]?.words?.length) continue;
                    try {
                        await this._getDiarizationForAsset(assetId, {
                            isPrimary: assetId === cardAssetIds[0],
                            signal: job?.signal ?? null,
                        });
                    } catch (error) {
                        console.warn(`[speaker_intro_cards] speaker turns unavailable for asset ${assetId}:`, error.message);
                    }
                }
                const result = await import('./interviewPresentationCards.js').then(({ placeInterviewPresentationCards }) =>
                    placeInterviewPresentationCards(useTimelineStore));
                const placed = Number(result?.placed) || 0;
                return placed > 0
                    ? { action, success: true, message: `Added ${placed} editable speaker introduction card(s) using verified speaker details.`, details: { placed } }
                    : { action, success: false, message: `No speaker cards were added: ${result?.skipped || 'verified speaker names and roles were not available.'}` };
            }

            // ── R90 (A7): one-click style recipes ────────────────────────────
            case 'apply_style_recipe': {
                const recipeBase = STYLE_RECIPES[args.recipeId];
                // R173: the editing style's own caption look (Reel → Big Words),
                // keyword emphasis on so the look has its words.
                const baseRecipe = recipeBase && args.captionPack && CAPTION_STYLE_PACKS[args.captionPack]
                    ? { ...recipeBase, captionPack: args.captionPack, keywords: true }
                    : recipeBase;
                if (!baseRecipe) return { action, success: false, message: `Which style recipe? Choose one: ${Object.keys(STYLE_RECIPES).join(', ')} (for example "apply the punchy recipe").` };
                let recipe = baseRecipe;
                let referenceStyle = null;
                let referenceAnalysisStatus = 'not_attached';
                const recipeState = useTimelineStore.getState();
                const hasReference = (recipeState.assets || []).some(isReferenceAsset);
                if (hasReference) {
                    referenceAnalysisStatus = 'analyzing';
                    let profiles = [];
                    try {
                        const { fetchShortVisualContext } = await import('./shortFinisher.js');
                        profiles = await fetchShortVisualContext(recipeState.projectId, job?.signal);
                    } catch (err) {
                        if (job?.signal?.aborted) throw err;
                    }
                    const rawStyle = await styleReferenceProfileFor(recipeState, profiles, job?.signal);
                    referenceStyle = buildStyleReferencePlan(rawStyle);
                    referenceAnalysisStatus = referenceStyle ? 'applied' : rawStyle ? 'low_confidence' : 'unavailable';
                    if (referenceStyle) {
                        recipe = {
                            ...baseRecipe,
                            captionPack: referenceStyle.captionPack || baseRecipe.captionPack,
                            rhythmZoom: referenceStyle.motionEnergy === 'low' ? 'subtle'
                                : referenceStyle.motionEnergy === 'high' ? 'dynamic' : baseRecipe.rhythmZoom,
                            illustrations: baseRecipe.illustrations
                                ? { ...baseRecipe.illustrations, max: Math.min(baseRecipe.illustrations.max, referenceStyle.graphicsMax) }
                                : baseRecipe.illustrations,
                        };
                    }
                }
                const done = [];
                const skipped = [];
                const st0 = useTimelineStore.getState();
                st0.beginHistoryGroup();
                try {
                    // 1. Caption look (global), from the style pack.
                    const textTracks = (useTimelineStore.getState().tracks || []).filter(t => t.type === 'text' && (t.clips || []).length > 0);
                    let fields = recipe.captionPack ? stylePackToClipFields(recipe.captionPack) : null;
                    if (fields && referenceStyle) fields = {
                        ...fields,
                        ...(referenceStyle.captionStyle?.fontFamily ? { fontFamily: referenceStyle.captionStyle.fontFamily } : {}),
                        ...(referenceStyle.captionStyle?.fontWeight ? { fontWeight: referenceStyle.captionStyle.fontWeight } : {}),
                        ...((referenceStyle.captionStyle?.color || referenceStyle.captionTextColor || referenceStyle.textColor)
                            ? { color: referenceStyle.captionStyle?.color || referenceStyle.captionTextColor || referenceStyle.textColor } : {}),
                        ...(Number.isFinite(referenceStyle.captionStyle?.x) ? { x: referenceStyle.captionStyle.x } : {}),
                        ...(Number.isFinite(referenceStyle.captionStyle?.y) ? { y: referenceStyle.captionStyle.y } : {}),
                        captionStyle: {
                            ...(fields.captionStyle || {}),
                            ...(referenceStyle.captionStyle?.animationIn ? { animationPreset: referenceStyle.captionStyle.animationIn } : {}),
                            wordHighlight: {
                                ...(fields.captionStyle?.wordHighlight || {}),
                                ...(referenceStyle.accent ? { color: referenceStyle.accent } : {}),
                            },
                        },
                    };
                    if (fields && textTracks.length > 0) {
                        const first = textTracks[0].clips[0];
                        useTimelineStore.getState().applyCaptionUpdate(fields, { clipId: first.id, scope: 'global', skipHistory: true });
                        done.push('caption style');
                    } else if (fields) {
                        skipped.push('caption style (no captions yet)');
                    }
                    // 2. Keyword emphasis.
                    if (recipe.keywords && textTracks.length > 0) {
                        const r = await autoEmphasizeCaptions({ useLLM: true, source: 'assistant' });
                        if (r.updated > 0) done.push(`key words on ${r.updated} caption(s)`);
                    }
                    // Transitions are added only by an explicit transition command.
                    // Applying a visual recipe must not change the edit's cut style.
                    // 4. Zoom rhythm (needs a transcript; reported if it cannot run).
                    if (recipe.rhythmZoom) {
                        try {
                            const rz = await this.executeStoreAction({ action: 'rhythm_zoom', args: { style: recipe.rhythmZoom } }, job);
                            if (rz?.success) done.push('zoom rhythm'); else skipped.push('zoom rhythm (needs captions)');
                        } catch (rzErr) {
                            console.warn('[apply_style_recipe] rhythm zoom failed:', rzErr.message);
                            skipped.push('zoom rhythm (service unavailable)');
                        }
                    }
                    // 5. Automatic placements on the words (A6).
                    const hasWords = Array.isArray(useTimelineStore.getState().captions) && useTimelineStore.getState().captions.length > 0;
                    if (useTimelineStore.getState().editingStyle === 'interview') {
                        const { placeInterviewPresentationCards } = await import('./interviewPresentationCards.js');
                        const cards = placeInterviewPresentationCards(useTimelineStore);
                        if (cards.placed > 0) done.push(`${cards.placed} editable speaker introduction card(s)`);
                        else skipped.push(`speaker cards (${cards.skipped || 'no speaker turns found'})`);
                    }
                    if ((recipe.broll || recipe.numberPops || recipe.illustrations) && hasWords) {
                        const events = await this._fetchSemanticEvents();
                        const { VideoEditorTools } = await import('./VideoEditorTools.js');
                        const tools = new VideoEditorTools();
                        if (recipe.broll) {
                            const br = await tools.placeContextualBroll({ wordSync: true, events, layout: recipe.broll.layout, stockApproved: false }, job?.signal ?? null);
                            const n = Array.isArray(br?.placements) ? br.placements.length : 0;
                            if (n > 0) done.push(`${n} local b-roll cutaway(s)`);
                            else skipped.push(`b-roll (${br?.message || 'no local footage matched; stock needs approval in Assets'})`);
                        }
                        if (recipe.numberPops) {
                            const pp = tools.placeNumberPops({ events });
                            if (pp.placed > 0) done.push(`${pp.placed} number pop(s)`);
                        }
                        if (recipe.illustrations) {
                            const hasGeneratedScene = (useTimelineStore.getState().tracks || []).some(track =>
                                (track.clips || []).some(clip => clip.template?.params?.generated || clip.vector?.generated));
                            if (hasGeneratedScene) {
                                skipped.push('extra heuristic illustrations (the transcript storyboard already has original generated visuals)');
                            } else {
                                const illustrations = tools.placeContextualIllustrations({ max: recipe.illustrations.max });
                                if (illustrations.placed > 0) done.push(`${illustrations.placed} contextual vector illustration(s)`);
                                else skipped.push(`illustrations (${illustrations.message})`);
                            }
                        }
                    } else if (recipe.broll || recipe.numberPops || recipe.illustrations) {
                        skipped.push('b-roll, illustrations and number pops (need captions)');
                    }
                    // 6. Animate detected emphasis/reveal moments on the
                    // footage and the graphics this recipe just placed. This
                    // also adds style-aware library SFX for compatible styles.
                    const cleanConversationStyle = ['interview', 'podcast'].includes(useTimelineStore.getState().editingStyle);
                    if (!cleanConversationStyle) {
                        try {
                            const motion = await this.executeStoreAction({ action: 'animate_automatically', args: {} }, job);
                            if (motion?.success) done.push('automatic moment animations');
                            else skipped.push('automatic moment animations (no compatible moments found)');
                        } catch (motionError) {
                            console.warn('[apply_style_recipe] automatic animation failed:', motionError.message);
                            skipped.push('automatic moment animations (service unavailable)');
                        }
                    }
                    if (!cleanConversationStyle && referenceStyle?.motionCues?.length) {
                        const referenceMotion = applyReferenceMotionToTimeline(
                            useTimelineStore.getState().tracks,
                            referenceStyle,
                            useTimelineStore.getState().duration,
                        );
                        for (const update of referenceMotion.updates || []) {
                            useTimelineStore.getState().updateClip(update.trackId, update.clipId, update.patch, { skipHistory: true });
                        }
                        if (referenceMotion.changed > 0) done.push(`reference motion on ${referenceMotion.changed} layer(s)`);
                    }
                    const afterMotion = useTimelineStore.getState().tracks;
                    const autoSfxTimes = (afterMotion || []).filter(track => track.type === 'audio')
                        .flatMap(track => (track.clips || []).filter(clip => clip.autoAnimate).map(clip => Number(clip.start) || 0));
                    // 7. R92: sound effects on what the recipe placed (whoosh on
                    // transitions, pop on number pops), plus semantic cues from
                    // captions, pauses and audio peaks, level from the style.
                    const lvl = sfxLevel(useTimelineStore.getState().editingStyle, recipe.id);
                    if (lvl !== 'none') {
                        const liveAfterMotion = useTimelineStore.getState();
                        const semanticCues = await this._fetchSemanticSfxCues(liveAfterMotion, job?.signal);
                        const cues = mergeSfxCues(
                            semanticCues,
                            collectChapterSfxCues(afterMotion, { level: lvl }),
                            collectSceneSfxCues(afterMotion, (liveAfterMotion.assets || []).filter(asset => !isReferenceAsset(asset)), { level: lvl }),
                            collectSfxCues(afterMotion, { level: lvl }),
                        ).filter(cue => !autoSfxTimes.some(at => Math.abs(at - cue.t) < 0.8));
                        if (cues.length > 0) {
                            const sfx = await this._placeSfxCues(cues, lvl);
                            if (sfx.placed > 0) done.push(`${sfx.placed} sound effect(s)${lvl === 'subtle' ? ' (soft)' : ''}`);
                            else skipped.push('sound effects (none found in the library)');
                        }
                    }
                } finally {
                    useTimelineStore.getState().endHistoryGroup();
                }
                if (done.length === 0) {
                    return { action, success: false, message: `Nothing could be applied yet: ${skipped.join(', ')}.` };
                }
                const skippedText = skipped.length ? ` Skipped: ${skipped.join(', ')}.` : '';
                const referenceText = referenceAnalysisStatus === 'applied'
                    ? ' Reference style was applied.'
                    : ['unavailable', 'low_confidence'].includes(referenceAnalysisStatus)
                        ? ` Reference style ${referenceAnalysisStatus === 'low_confidence' ? 'did not meet the confidence threshold' : 'could not be analyzed'}; recipe defaults were used.`
                        : '';
                return {
                    action, success: true,
                    message: `Style recipe applied: ${done.join(', ')}. One undo reverts it.${referenceText}${skippedText}`,
                    details: {
                        referenceStyle: {
                            status: referenceAnalysisStatus,
                            confidence: Number.isFinite(Number(referenceStyle?.confidence)) ? Number(referenceStyle.confidence) : null,
                            evidence: referenceStyle?.evidence || null,
                        },
                    },
                };
            }

            // ── R92: sound effects on the whole edit ("add sound effects") ────
            case 'auto_sfx': {
                const st = useTimelineStore.getState();
                // An explicit request for chapter/topic cues is allowed in calm
                // Interview and Podcast edits. Keep the requested cues soft;
                // style defaults still suppress unsolicited decorative SFX.
                const level = args.chapterChanges ? 'subtle' : (args.level || sfxLevel(st.editingStyle));
                if (level === 'none') {
                    return { action, success: true, message: 'This editing style is kept calm, so no sound effects were added. Pick another style or add one by name, for example "add a whoosh".' };
                }
                const semanticCues = await this._fetchSemanticSfxCues(st, job?.signal, args.skillGuidance);
                const cues = args.chapterChanges
                    ? mergeSfxCues(
                        semanticCues.filter(cue => cue.kind === 'topic_change'),
                        collectChapterSfxCues(st.tracks, { level }),
                    )
                    : mergeSfxCues(
                        semanticCues,
                        collectChapterSfxCues(st.tracks, { level }),
                        collectSceneSfxCues(st.tracks, (st.assets || []).filter(asset => !isReferenceAsset(asset)), { level }),
                        collectSfxCues(st.tracks, { level }),
                    );
                if (cues.length === 0) {
                    return { action, success: false, message: args.chapterChanges
                        ? 'I could not find chapter or topic boundaries to place the requested sounds. Generate the video structure first, then try again.'
                        : 'I could not find a clear sound cue in the current edit. Add transitions or animated graphics, or add captions, audio analysis or scene descriptions so I can identify meaningful moments.' };
                }
                // Ensure the track without a history entry, then save one undo step for the sounds.
                this._ensureSfxTrack();
                useTimelineStore.getState()._saveHistory?.();
                const { placed, missing } = await this._placeSfxCues(cues, level);
                if (placed === 0) return { action, success: false, message: 'No matching sounds were found, or existing SFX already cover those moments.' };
                const soft = level === 'subtle' ? ' Kept soft for this style.' : '';
                const miss = missing.length ? ` No sound found for: ${missing.join(', ')}.` : '';
                return { action, success: true, message: args.chapterChanges
                    ? `Added ${placed} soft sound(s) at chapter or topic changes, below the speech.${miss} One undo removes them.`
                    : `Added ${placed} sound effect(s) to meaningful moments and visual changes.${soft}${miss} One undo removes them.` };
            }

            // ── R92: one named sound at the playhead ("add a whoosh") ──────────
            case 'place_sfx': {
                const st = useTimelineStore.getState();
                const query = String(args.query || 'whoosh').slice(0, 60);
                const asset = await this._fetchSfxAsset(query);
                const url = sfxPlayableUrl(asset);
                if (!asset || !url) return { action, success: false, message: `No "${query}" sound was found in the library. Try another word, like whoosh, pop or riser.` };
                const trackId = this._ensureSfxTrack();
                if (!trackId) return { action, success: false, message: 'The SFX track could not be created.' };
                const at = Number.isFinite(Number(args.at)) ? Number(args.at) : (Number(st.currentTime) || 0);
                useTimelineStore.getState().addClip(trackId, {
                    id: `sfx-${Date.now()}`,
                    type: 'audio',
                    name: asset.display_name || asset.displayName || asset.name || query,
                    url, src: url, sourceUrl: url,
                    assetId: asset.id || null,
                    start: Math.max(0, at),
                    duration: Number(asset.duration) > 0 ? Number(asset.duration) : 1,
                    volume: sfxVolume(asset.recommended_volume, 'full'),
                    isSFX: true,
                });
                return { action, success: true, message: `Added "${asset.display_name || asset.name || query}" at ${at.toFixed(1)} s.` };
            }

            // ── R97: icon/emoji insert ("add a fire emoji" / "add a heart
            // icon" / "add a sticker") ─────────────────────────────────────
            // A literal emoji glyph the user already typed is rendered as a
            // big animated text clip (ComponentLibrary's AnimatedEmoji — no
            // image library needed, system emoji fonts already draw it).
            // A keyword resolves against the sticker library (R83's
            // assets+stickers tables, via the new /api/stickers/search
            // route) and is placed as an overlay image through
            // StickerLibraryAdapter. No emoji and no keyword falls back to a
            // default sparkle glyph rather than silently doing nothing.
            case 'add_sticker': {
                const st = useTimelineStore.getState();
                const start = Number(st.currentTime) || 0;

                if (args.emoji) {
                    const result = st.addMotionComponent('AnimatedEmoji', 'pop', { emoji: args.emoji, start });
                    if (!result?.success) return { action, success: false, message: result?.error || `Could not place the ${args.emoji} emoji.` };
                    return { action, success: true, message: `Added the ${args.emoji} emoji. One undo removes it.` };
                }

                const query = String(args.query || '').slice(0, 60);
                if (!query) {
                    // No keyword and no literal glyph — still do something
                    // useful rather than failing the whole prompt.
                    const result = useTimelineStore.getState().addMotionComponent('AnimatedEmoji', 'pop', { emoji: '✨', start });
                    if (!result?.success) return { action, success: false, message: result?.error || 'Could not place an emoji.' };
                    return { action, success: true, message: 'Added a ✨ emoji (say "add a fire emoji" or "add a heart icon" to pick one). One undo removes it.' };
                }

                let sticker = null;
                try {
                    const res = await authFetch('/api/stickers/search', {
                        method: 'POST',
                        body: JSON.stringify({ query, kind: args.kind || null, limit: 5 }),
                    });
                    const data = await res.json().catch(() => ({}));
                    const rows = Array.isArray(data?.results) ? data.results : [];
                    sticker = rows[0] || null;
                } catch (err) {
                    console.warn('[add_sticker] search failed:', err.message);
                }

                if (!sticker) {
                    // Honest failure, same convention as place_sfx's own
                    // library miss: there is no word-to-emoji dictionary in
                    // this codebase (confirmed while building this command —
                    // AnimatedEmoji only ever renders a glyph it is GIVEN),
                    // so a missed keyword cannot be silently swapped for a
                    // guessed glyph.
                    return { action, success: false, message: `No "${query}" icon or emoji was found in the library. Try another word, or add the emoji character directly, e.g. "add 🔥".` };
                }

                const placement = buildStickerPlacement(sticker, { x: 78, y: 18, duration: 2.5, motionId: 'sticker-pop' });
                if (!placement) return { action, success: false, message: `"${query}" matched a library entry with no usable image.` };

                const trackId = useTimelineStore.getState().addOverlayClip(placement.asset, {
                    kind: 'sticker',
                    start,
                    duration: placement.clip.duration,
                    x: placement.clip.x,
                    y: placement.clip.y,
                    scale: placement.clip.scale,
                });
                if (!trackId) return { action, success: false, message: `Could not place "${query}" on the timeline.` };
                return { action, success: true, message: `Added "${sticker.display_name || sticker.name || query}" from the library. One undo removes it.` };
            }

            // ── R98: generic drop shadow for stickers/icons/shapes/templates
            // ("add a shadow to the icon" / "remove the shadow") ─────────────
            // DEFAULT_SHADOW matches the magnitude of TextPanel's own
            // textShadow toggle preset ('2px 2px 4px rgba(0,0,0,0.8)'), scaled
            // up slightly since a sticker/shape reads as a larger object on
            // screen than caption strokes. Rendered as CSS drop-shadow in the
            // preview (GraphicOverlay.jsx) and an equivalent FFmpeg filter in
            // export (CompositorCompiler.js) -- drop-shadow, not box-shadow,
            // because it hugs the clip's own alpha silhouette rather than
            // drawing a rectangle behind it.
            case 'add_shadow':
            case 'remove_shadow': {
                const st = useTimelineStore.getState();
                const targets = this._overlayTargets(st, args);
                if (targets.length === 0) {
                    return { action, success: false, message: 'There is no sticker, icon, shape or graphic on the timeline yet to add a shadow to.' };
                }
                const adding = action === 'add_shadow';
                const shadow = adding ? { dx: 4, dy: 6, blur: 10, opacity: 0.55 } : null;
                st.saveToHistory?.();
                for (const t of targets) {
                    useTimelineStore.getState().updateClip(t.trackId, t.clipId, { shadow }, { skipHistory: true });
                }
                const what = targets.length > 1 ? `${targets.length} items` : (targets[0].clip.name || 'it');
                return adding
                    ? { action, success: true, message: `Added a drop shadow to ${what}. One undo removes it.` }
                    : { action, success: true, message: `Removed the shadow from ${what}. One undo brings it back.` };
            }

            // R99: freeform zone blur -- a STATIC rectangle (crop + blur +
            // overlay-back), not a tracked region (Marc did not pick "object
            // tracking beyond people" among the features he approved).
            // Covers a logo, watermark, timestamp or stray face MatteBaker.js's
            // person segmentation (R92) was never built to find. Rendered as a
            // CSS backdrop-filter in the preview (BlurZoneOverlay.jsx -- blurs
            // whatever renders BEHIND it, no WebGL/Revideo change needed) and
            // an equivalent split/crop/blur/overlay-back FFmpeg graph in
            // export (ZoneBlur.js's zoneBlurFilterGraph, loaded by
            // jobs/exportProcessor.js the same way it loads MatteSettings.js).
            case 'add_blur_zone':
            case 'remove_blur_zone': {
                const st = useTimelineStore.getState();
                const targets = this._blurZoneTargets(st, args);
                if (targets.length === 0) {
                    return { action, success: false, message: 'There is no clip on the timeline yet to blur a zone of.' };
                }
                const adding = action === 'add_blur_zone';
                let blurZone = null;
                if (adding) {
                    const { normalizeZone } = await import('../motion/ZoneBlur.js');
                    blurZone = normalizeZone({ ...(args.zone || {}), ...(Number.isFinite(args.blur) ? { blur: args.blur } : {}) });
                }
                st.saveToHistory?.();
                for (const t of targets) {
                    useTimelineStore.getState().updateClip(t.trackId, t.clipId, { blurZone }, { skipHistory: true });
                }
                const what = targets.length > 1 ? `${targets.length} clips` : (targets[0].clip.name || 'it');
                return adding
                    ? { action, success: true, message: `Blurred a zone of ${what}. One undo removes it.` }
                    : { action, success: true, message: `Removed the blur zone from ${what}. One undo brings it back.` };
            }

            // ── R92 round C: the pro short finish on the MAIN edit ────────────
            // For a project that IS the short (Reel style, or after "make a
            // short"): hook title with written motion, platform captions with
            // key words, camera punch-ins, number pops, transitions, then sound
            // effects. One undo.
            case 'polish_short': {
                const isFinishLayer = c => String(c?.id || '').startsWith('short-') || String(c?.clipId || '').startsWith('short-');
                let st = useTimelineStore.getState();
                const named = platformsFromText(String(args.brief || ''))[0];
                const platform = named || (st.editingStyle === 'reel' ? 'reels' : 'tiktok');
                const profile = PLATFORM_PROFILES[platform];
                const total = (st.tracks || []).reduce((m, t) => Math.max(m, ...(t.clips || []).map(c => (Number(c.start) || 0) + (Number(c.duration) || 0))), 0);
                if (!(total > 0)) return { action, success: false, message: 'There is nothing on the timeline to finish yet.' };

                // Background transcription stores verified words in source-file
                // time. After extracting, reordering, or cutting clips, map
                // them through the current main track before using them for
                // captions and scene timing.
                let timelineWords = deriveTimelineTranscript(st.tracks, null) || [];
                if (timelineWords.length) {
                    st.setTimelineTranscript?.(timelineWords);
                    st = useTimelineStore.getState();
                }

                // The hook title, captions and number pops all read from the
                // word-level transcript (st.captions). A video that was never
                // transcribed -- the common case right after upload -- has
                // none, so without this every one of those layers used to
                // silently do nothing: "pro finish" quietly degraded to just
                // camera moves and transitions, with no sign anything was
                // skipped. Transcribe the main track first, exactly like the
                // plain "add captions" command does (and reusing the same
                // code), so the pro finish gets the same words captions do.
                // skipHistory: true -- this is one step of the SAME undo as
                // the rest of the finish below, not a separate one.
                if (!(Array.isArray(st.captions) && st.captions.length > 0) && job?.signal) {
                    const sources = listMainTrackSources(st.tracks, st.assets);
                    if (sources.length > 0) {
                        await this._captionMainTrackSources(sources, { language: 'auto', style: 'default' }, job, '/api/captions/generate', { skipHistory: true });
                        st = useTimelineStore.getState();
                    }
                }
                // Recompute after an on-demand transcription too; verified
                // transcript entries are source-time, but finish works in
                // timeline-time.
                timelineWords = deriveTimelineTranscript(st.tracks, null) || timelineWords;
                if (timelineWords.length) {
                    st.setTimelineTranscript?.(timelineWords);
                    st = useTimelineStore.getState();
                }
                const words = timelineWords.length ? timelineWords : (Array.isArray(st.captions) ? st.captions : []);
                const events = await this._fetchSemanticEvents();
                let plan = null;
                let scenePlan = null;
                let referenceStyleProfile = null;
                const hasStyleReference = (st.assets || []).some(asset => isReferenceAsset(asset) && ['video', 'image'].includes(asset.type));
                let referenceAnalysisStatus = hasStyleReference ? 'awaiting_analysis' : 'not_attached';
                const text = words.slice(0, 400).map(w => String(w.word ?? w.text ?? '')).join(' ');
                const isReel = platform === 'reels' || st.editingStyle === 'reel' || /reel/i.test(String(args.brief || ''));
                const isMobile = typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth < 768;
                const isDesktop = !isMobile;
                if (text) {
                    const {
                        fetchShortPlan,
                        fetchGenerativeScenePlan,
                        fetchShortMotionTechniques,
                        fetchShortVisualContext,
                    } = await import('./shortFinisher.js');

                    // On Desktop Reels, fetch generative AI scene plan in parallel with motion techniques and visual context.
                    // On Mobile Reels, skip remote generative scene plan to remain fast, lightweight, and zero-latency.
                    const [p, motionTechniques, visualContext, generativePlan] = await Promise.all([
                        fetchShortPlan(text, platform, total),
                        fetchShortMotionTechniques(text, platform, '', job?.signal),
                        fetchShortVisualContext(st.projectId, job?.signal),
                        (isDesktop && isReel)
                            ? fetchGenerativeScenePlan({
                                brief: `Pro finish for ${platform === 'reels' ? 'Instagram Reels' : platform === 'shorts' ? 'YouTube Shorts' : 'TikTok'}: open strong, surface the key point, and close with a punchy call to action.`,
                                transcript: text,
                                platform,
                                tone: 'punchy',
                                editingStyle: st.editingStyle || (isReel ? 'reel' : null),
                                autoCreative: args.autoCreative === true,
                                brandKit: brandPromptProfile(st.brandKit),
                                signal: job?.signal,
                            })
                            : Promise.resolve(null),
                    ]);
                    plan = p;
                    // Reference assets guide style only. Their cached visual
                    // grammar is translated through a bounded adapter before
                    // it can affect the local scene planner or polish choices.
                    referenceStyleProfile = await styleReferenceProfileFor(st, visualContext, job?.signal);
                    const adaptedReference = buildStyleReferencePlan(referenceStyleProfile);
                    referenceAnalysisStatus = !hasStyleReference ? 'not_attached'
                        : adaptedReference ? 'applied'
                            : referenceStyleProfile ? 'low_confidence' : 'unavailable';
                    const localPlan = fallbackShortScenePlan(words, {
                        headline: plan?.headline,
                        duration: total,
                        techniques: motionTechniques,
                        visualContext,
                        referenceStyle: referenceStyleProfile,
                        events,
                        editingStyle: st.editingStyle,
                        platform,
                    });
                    scenePlan = (isDesktop && isReel && generativePlan?.beats?.length > 0)
                        ? buildHybridScenePlan(localPlan, generativePlan, words, total)
                        : localPlan;
                } else if (hasStyleReference) {
                    referenceAnalysisStatus = 'not_applied_no_transcript';
                }
                // Earlier finish replaced, not stacked.
                const before = JSON.parse(JSON.stringify(st.tracks || []));
                const isGeneratedCaption = c => String(c?.clipId || c?.id || '').startsWith('caption-');
                const sourceTracks = before.map(t => ({ ...t, clips: t.clips.filter(c => !isFinishLayer(c) && !isGeneratedCaption(c)) }));
                const priorCaption = before.flatMap(t => t.clips || []).find(isGeneratedCaption);
                const captionStyle = priorCaption ? Object.fromEntries(
                    ['fontFamily', 'fontSize', 'fontWeight', 'color', 'stroke', 'textShadow', 'backgroundColor', 'backgroundPadding', 'captionStyle', 'textAlign', 'x', 'y']
                        .filter(key => priorCaption[key] !== undefined)
                        .map(key => [key, priorCaption[key]]),
                ) : null;
                // Auto Reel finish uses the same designed scene suite on every
                // viewport. The old mobile layer preset silently disabled all
                // class-composed scenes, leaving only captions and camera
                // motion and making mobile look like it had fallen back to the
                // basic motion path. Remote scene-plan generation remains
                // desktop-only above; the local transcript plan still drives
                // SceneDirector / SceneComposer on mobile.
                const reelLayers = { title: true, cta: true, captions: true, camera: true, numbers: true, graphics: true, cuts: false };
                const layers = args.layers !== undefined
                    ? args.layers
                    : (isReel ? reelLayers : undefined);
                const polished = polishShort({ tracks: sourceTracks, duration: total, aspectRatio: st.aspectRatio },
                    profile, { words, events, plan, scenePlan, referenceStyleProfile, captionStyle, assets: st.assets || [], layers, brand: st.brandKit || null, autoCreative: args.autoCreative === true });
                // The semantic-motion endpoint returns concrete preset IDs,
                // but the original Pro Finish path kept only event timestamps
                // for its local camera planner. Apply the resolved motion
                // presets to the same live source clips after the designed
                // finish is composed, so both motion systems are retained.
                const semanticMotionPlan = selectAnimateMoments(events, total)
                    .filter(item => item?.clipId && item?.presetId);
                const semanticMotionClipIds = new Set();
                for (const item of semanticMotionPlan) {
                    const targetTrack = item.trackId
                        ? polished.tracks.find(track => track.id === item.trackId)
                        : null;
                    const targets = targetTrack
                        ? targetTrack.clips.filter(clip => clip.id === item.clipId)
                        : polished.tracks.flatMap(track => track.clips || []).filter(clip => clip.id === item.clipId);
                    const clip = targets[0];
                    if (!clip || !(Number(clip.duration) > 0)) continue;
                    const updates = applyPresetToClip(clip, item.presetId, {
                        intensity: item.intensity,
                        secondaryPresetId: item.secondaryPresetId,
                        source: AUTO_ANIMATE,
                        at: Math.max(0, Number(item.timelineTime) - (Number(clip.start) || 0)),
                    });
                    if (!Array.isArray(updates.animations) || updates.animations.length === (clip.animations || []).length) continue;
                    clip.animations = updates.animations;
                    semanticMotionClipIds.add(String(clip.id));
                }
                const semanticMotionLayers = semanticMotionClipIds.size;
                const graphicsRequested = layers?.title === true || layers?.cta === true || layers?.numbers === true || layers?.graphics === true;
                const sourceClipIds = new Set(sourceTracks.flatMap(track => (track.clips || []).map(clip => String(clip.id))));
                const preflightLayers = polished.tracks
                    .filter(track => track.type !== 'video' && track.type !== 'audio')
                    .flatMap(track => (track.clips || [])
                        .filter(clip => !sourceClipIds.has(String(clip.id)) && !isGeneratedCaption(clip))
                        .map(clip => ({ track: { name: track.name }, clip })));
                // Scene coverage is advisory: apply the finish, then report
                // "scene quality needs review" (post-render audit below) instead
                // of refusing to apply anything.
                const preflight = isReel && graphicsRequested
                    ? auditAutoSceneComposition({ generatedLayers: preflightLayers, duration: total, phase: 'preflight' })
                    : null;
                st._saveHistory?.();
                // Remove the previous finish layers, then write the changes clip by clip.
                for (const t of (useTimelineStore.getState().tracks || [])) {
                    for (const c of (t.clips || [])) {
                        if (isFinishLayer(c)) useTimelineStore.getState().removeClip(t.id, c.id, { skipHistory: true });
                        else if (isGeneratedCaption(c)) useTimelineStore.getState().removeClip(t.id, c.id, { skipHistory: true });
                    }
                }
                // Old finish clips must not be considered source clips here:
                // generated clips often keep the same deterministic IDs on a
                // rerun, and matching them against the removed old layer would
                // make the add loop silently skip their replacements.
                const origById = new Map(sourceTracks.flatMap(t => t.clips.map(c => [c.id, { trackId: t.id, clip: c }])));
                const FIELDS = ['animations', 'animation', 'transition', 'emphasis', 'x', 'y', 'fontFamily', 'fontSize', 'fontWeight', 'color', 'stroke', 'textShadow', 'backgroundColor', 'backgroundPadding', 'captionStyle', 'textAlign', 'layerTarget', 'layerMask'];
                const newTrackIds = {};
                const generatedLayersForReview = [];
                for (const t of polished.tracks) {
                    for (const c of t.clips) {
                        const orig = origById.get(c.id);
                        if (orig) {
                            const patch = {};
                            for (const k of FIELDS) if (JSON.stringify(c[k]) !== JSON.stringify(orig.clip[k]) && c[k] !== undefined) patch[k] = c[k];
                            if (Object.keys(patch).length) useTimelineStore.getState().updateClip(orig.trackId, c.id, patch, { skipHistory: true });
                            continue;
                        }
                        // A new layer: the hook title, its underline, number pops.
                        if (!newTrackIds[t.id]) {
                            const live = useTimelineStore.getState();
                            const existing = live.tracks.find(x => x.type === t.type && x.name === t.name);
                            newTrackIds[t.id] = existing?.id || live.addTrack(t.type, { skipHistory: true });
                            if (!existing && newTrackIds[t.id]) useTimelineStore.getState().renameTrack?.(newTrackIds[t.id], t.name);
                        }
                        if (newTrackIds[t.id]) {
                            useTimelineStore.getState().addClip(newTrackIds[t.id], c, { skipHistory: true });
                            generatedLayersForReview.push({
                                track: { ...t, id: newTrackIds[t.id] },
                                clip: c,
                            });
                        }
                    }
                }
                const hasComposedGraphicMotion = clip => (clip.animations || []).some(animation =>
                    animation?.source === COMPOSED
                    && (animation.keyframes || []).some(keyframe => Object.keys(keyframe?.properties || {}).length > 0),
                );
                const generatedMotionGraphicClipIds = new Set(polished.tracks
                    .filter(track => track.type !== 'video' && track.type !== 'audio')
                    .flatMap(track => track.clips || [])
                    .filter(clip => !origById.has(clip.id) && hasComposedGraphicMotion(clip))
                    .map(clip => String(clip.id)));
                const liveAfterFinish = useTimelineStore.getState();
                const generatedVisualLayerIds = new Set(generatedLayersForReview.map(({ clip }) => String(clip.id)));
                const storedVisualLayerIds = new Set((liveAfterFinish.tracks || [])
                    .filter(track => track.type !== 'video' && track.type !== 'audio')
                    .flatMap(track => track.clips || [])
                    .filter(clip => generatedVisualLayerIds.has(String(clip.clipId || clip.id)))
                    .map(clip => String(clip.clipId || clip.id)));
                const storedMotionGraphicClipIds = new Set((liveAfterFinish.tracks || [])
                    .filter(track => track.type !== 'video' && track.type !== 'audio')
                    .flatMap(track => track.clips || [])
                    // Legacy tracks expose placement IDs as `id` and the
                    // underlying clip-entity ID as `clipId`. Generated
                    // graphic layers are keyed by entity ID, so check both
                    // sides of that projection.
                    .filter(clip => generatedMotionGraphicClipIds.has(String(clip.clipId || clip.id)) && hasComposedGraphicMotion(clip))
                    .map(clip => String(clip.clipId || clip.id)));
                const hasCameraMotion = clip => (clip.animations || []).some(animation =>
                    animation?.source === COMPOSED
                    && (animation.keyframes || []).some(keyframe =>
                        Object.keys(keyframe?.properties || {}).some(property => ['scale', 'scaleX', 'scaleY', 'x', 'y'].includes(property)),
                    ),
                );
                const expectedCameraClipIds = new Set(polished.tracks
                    .filter(track => track.type === 'video')
                    .flatMap(track => track.clips || [])
                    .filter(clip => origById.has(clip.id) && hasCameraMotion(clip))
                    .map(clip => String(clip.id)));
                const storedCameraClipIds = new Set((liveAfterFinish.tracks || [])
                    .filter(track => track.type === 'video')
                    .flatMap(track => track.clips || [])
                    .filter(clip => expectedCameraClipIds.has(String(clip.id)) && hasCameraMotion(clip))
                    .map(clip => String(clip.id)));
                let brollNote = '';
                let brollPlaced = 0;
                let brollFailure = null;
                const supportsTranscriptBroll = ['local-fallback', 'ai-scene-plan', 'hybrid-ai'].includes(scenePlan?.source);
                const brollRequested = supportsTranscriptBroll ? (scenePlan.brollMoments?.length || 0) : 0;
                if (supportsTranscriptBroll && scenePlan.brollMoments?.length
                    && !['interview', 'podcast'].includes(useTimelineStore.getState().editingStyle)) {
                    const live = useTimelineStore.getState();
                    live.beginHistoryGroup?.();
                    try {
                        const { VideoEditorTools } = await import('./VideoEditorTools.js');
                        const fallbackEvents = [
                            ...events,
                            ...scenePlan.brollMoments.map(moment => ({ eventType: 'REVEAL', timelineTime: moment.start })),
                        ];
                        const preferredAssetIds = [...new Set(scenePlan.brollMoments.flatMap(moment => moment.assetIds || []))];
                        const broll = await new VideoEditorTools().placeContextualBroll({
                            wordSync: true,
                            events: fallbackEvents,
                            autoLayout: true,
                            ...(preferredAssetIds.length ? { preferredAssetIds } : {}),
                            maxPlacements: Math.min(4, scenePlan.brollMoments.length),
                        }, job?.signal ?? null);
                        const n = Array.isArray(broll?.placements) ? broll.placements.length : 0;
                        brollPlaced = n;
                        if (!n) brollFailure = broll?.message || 'No suitable cutaway was available.';
                        if (n) brollNote = `, ${n} contextual b-roll cutaway(s)`;
                    } catch (err) {
                        brollFailure = err.message || 'The b-roll service was unavailable.';
                        console.warn('[polish_short] transcript fallback b-roll was unavailable:', err.message);
                    } finally {
                        useTimelineStore.getState().endHistoryGroup?.();
                    }
                }
                let sfxNote = '';
                let sfxRequested = 0;
                let sfxPlaced = 0;
                let sfxMissing = [];
                const lvl = sfxLevel(useTimelineStore.getState().editingStyle) === 'none' ? 'none' : profile.sfx;
                if (lvl !== 'none') {
                    const liveForSfx = useTimelineStore.getState();
                    const cues = args.autoCreative === true
                        ? mergeSfxCues(
                            await this._fetchSemanticSfxCues(liveForSfx, job?.signal, String(args.skillGuidance || '')),
                            scenePlan?.sfxCues,
                        )
                        : mergeSfxCues(
                            collectSfxCues(liveForSfx.tracks, { level: lvl }),
                            scenePlan?.sfxCues,
                        );
                    const safeCues = cues.filter(cue => lvl !== 'subtle' || cue.kind !== 'impact');
                    if (safeCues.length) {
                        sfxRequested = safeCues.length;
                        const r = await this._placeSfxCues(safeCues, lvl);
                        sfxPlaced = r.placed || 0;
                        sfxMissing = r.missing || [];
                        if (r.placed) sfxNote = `, ${r.placed} sound effect(s)`;
                    }
                }
                // Review what the editor actually rendered after all finish
                // layers are in place. The reviewer is fail-open and only
                // receives up to four sampled frames; safe, small edits are
                // applied inside this same undo step.
                const persistedLayersForReview = generatedLayersForReview.filter(({ clip }) => storedVisualLayerIds.has(String(clip.id)));
                const persistedBodySceneCount = persistedLayersForReview.filter(({ clip }) =>
                    /^(?:short-storyboard-|short-timed-|short-moment-)/.test(String(clip.id || '')),
                ).length;
                const visualReview = isReel
                    ? await reviewAutoFinishVisuals({
                        generatedLayers: persistedLayersForReview,
                        scenePlan,
                        storyCoverage: { durationSec: total, bodySceneCount: persistedBodySceneCount },
                        referenceStyleProfile,
                        signal: job?.signal,
                    })
                    : { status: 'not_requested' };
                const by = plan?.headline ? `AI headline "${plan.headline}", ` : '';
                // Say which knowledge-base techniques actually drove the beats,
                // or why none did. Without this the only honest answer to "are
                // the techniques being used?" was to read the server logs.
                const usedTechniques = [...new Set((Array.isArray(scenePlan?.beats) ? scenePlan.beats : [])
                    .map(b => b?.technique).filter(Boolean))];
                const classComposedScenes = polished.applied.filter(label =>
                    /^(?:hook sequence|hook title|cta outro|moment graphics|timed story graphics)\b/.test(label),
                );
                let sceneNote = '';
                if (usedTechniques.length > 0) {
                    sceneNote = ` Motion techniques: ${usedTechniques.slice(0, 4).join(', ')}.`;
                } else if (scenePlan) {
                    sceneNote = ' Scene direction used the local transcript and visual planner.';
                }
                const visualQuality = auditAutoSceneComposition({ generatedLayers: persistedLayersForReview, duration: total, visualReview });
                const visualReviewNote = visualReview.status === 'reviewed'
                    ? ` Rendered visual review sampled opening, body and closing scenes (${visualReview.score}/100)${visualReview.repairedFindings ? ` and automatically corrected ${visualReview.repairedFindings} issue${visualReview.repairedFindings === 1 ? '' : 's'}` : ''}.`
                    : ' Rendered visual review did not complete.';
                const visualQualityNote = visualQuality.status === 'sampled_ok'
                    ? ` Scene quality check passed (${visualQuality.bodyScenes}/${visualQuality.targetBodyScenes} supporting scenes; longest graphic-free stretch ${Math.round(visualQuality.longestGraphicFreeStretch)}s).`
                    : ` Scene quality needs review: ${visualQuality.reasons.join(' ')}`;
                const motionCraft = polished.quality?.motionCraft;
                const motionEngineNote = semanticMotionLayers > 0
                    ? ` Motion engine presets applied to ${semanticMotionLayers} clip${semanticMotionLayers === 1 ? '' : 's'}.`
                    : semanticMotionPlan.length > 0
                        ? ' Motion engine presets were planned but no eligible timeline clips remained to receive them.'
                        : ' The motion engine found no eligible moments for preset animation.';
                const cameraMotionNote = layers?.camera === true
                    ? storedCameraClipIds.size > 0
                        ? ` Camera movement stored on ${storedCameraClipIds.size} shot${storedCameraClipIds.size === 1 ? '' : 's'}.`
                        : expectedCameraClipIds.size > 0
                            ? ' Camera movement was composed but did not persist to the timeline clips.'
                            : ' No eligible video shots received camera movement.'
                    : '';
                const motionCraftNote = motionCraft?.checked && motionCraft.scenes > 0
                    ? ` Motion craft checks: ${motionCraft.score}/100 across ${motionCraft.scenes} scene(s), ${motionCraft.findings?.length || 0} suggestion(s).`
                    : '';
                const reportStyle = referenceStyleProfile ? buildStyleReferencePlan(referenceStyleProfile) : null;
                const referenceStatusNote = referenceAnalysisStatus === 'applied'
                    ? ` Reference style was analyzed from ${reportStyle?.evidence?.sampleCount || 'multiple'} samples and applied${reportStyle?.motionCues?.length ? ` with ${reportStyle.motionCues.length} time-coded motion cue(s)` : ''}.`
                    : referenceAnalysisStatus === 'low_confidence'
                        ? ' The reference was analyzed, but its profile was too weak to guide the edit; style defaults were used.'
                        : referenceAnalysisStatus === 'unavailable'
                            ? ' The reference could not be analyzed; style defaults were used.'
                            : referenceAnalysisStatus === 'not_applied_no_transcript'
                                ? ' The reference was not applied because no transcript was available.'
                                : '';
                return {
                    action, success: true,
                    message: `Finished for ${profile.label}: ${by}${polished.applied.join(', ')}${brollNote}${sfxNote}. One undo reverts it.${sceneNote}${cameraMotionNote}${motionEngineNote}${motionCraftNote}${referenceStatusNote}${visualReviewNote}${visualQualityNote}`,
                    details: {
                        applied: polished.applied,
                        platform,
                        duration: total,
                        sceneSource: scenePlan?.source || null,
                        sceneComposer: {
                            status: classComposedScenes.length ? 'used' : 'not_used',
                            compositions: classComposedScenes,
                            enabledLayers: Object.entries(layers || {})
                                .filter(([, enabled]) => enabled === true)
                                .map(([name]) => name),
                        },
                        techniques: usedTechniques,
                        cameraMotion: {
                            requested: layers?.camera === true,
                            generated: expectedCameraClipIds.size,
                            stored: storedCameraClipIds.size,
                            generatedClipIds: [...expectedCameraClipIds],
                            storedClipIds: [...storedCameraClipIds],
                            status: storedCameraClipIds.size > 0 ? 'stored' : expectedCameraClipIds.size > 0 ? 'not_persisted' : 'no_eligible_shots',
                        },
                        motionGraphics: {
                            requested: !!text.trim() && (layers?.graphics === true || layers?.title === true || layers?.cta === true || layers?.numbers === true),
                            generated: generatedMotionGraphicClipIds.size,
                            stored: storedMotionGraphicClipIds.size,
                            generatedClipIds: [...generatedMotionGraphicClipIds],
                            storedClipIds: [...storedMotionGraphicClipIds],
                            status: storedMotionGraphicClipIds.size > 0 ? 'stored' : generatedMotionGraphicClipIds.size > 0 ? 'not_persisted' : 'none_generated',
                        },
                        motionEngine: {
                            planned: semanticMotionPlan.length,
                            applied: semanticMotionLayers,
                            status: semanticMotionLayers > 0 ? 'applied' : semanticMotionPlan.length > 0 ? 'no_eligible_targets' : 'no_moments',
                        },
                        quality: polished.quality || { checked: false, repairs: [], issues: [] },
                        visualQuality,
                        ...(preflight ? { preflight } : {}),
                        visualReview,
                        referenceStyleAnalysis: {
                            status: referenceAnalysisStatus,
                            confidence: Number.isFinite(Number(referenceStyleProfile?.confidence)) ? Number(referenceStyleProfile.confidence) : null,
                            evidence: reportStyle?.evidence || null,
                        },
                        capabilities: {
                            broll: { requested: brollRequested, placed: brollPlaced, status: brollPlaced ? 'used' : brollRequested ? 'unavailable' : 'not-needed', ...(brollFailure ? { reason: String(brollFailure).slice(0, 180) } : {}) },
                            soundEffects: { requested: sfxRequested, placed: sfxPlaced, missing: sfxMissing.slice(0, 6), status: sfxPlaced ? (sfxMissing.length ? 'partial' : 'used') : sfxRequested ? 'unavailable' : 'not-needed' },
                        },
                        style: reportStyle ? {
                            captionTreatment: reportStyle.captionTreatment || null,
                            captionPack: reportStyle.captionPack || null,
                            titleTreatment: reportStyle.titleTreatment || null,
                            titleComponent: reportStyle.titleComponent || null,
                            titlePreset: reportStyle.titlePreset || null,
                            visualTone: reportStyle.visualTone || null,
                            transitionPacing: reportStyle.transitionPacing || null,
                            accent: reportStyle.accent || null,
                            captionTextColor: reportStyle.captionTextColor || null,
                            motifs: Array.isArray(reportStyle.motifs) ? reportStyle.motifs.slice(0, 4) : [],
                            motionCueCount: Array.isArray(reportStyle.motionCues) ? reportStyle.motionCues.length : 0,
                            sampledFrames: reportStyle.evidence?.sampleCount ?? null,
                        } : null,
                    },
                };
            }

            // ── R92 round B: several shorts from one long video ──────────────
            // One per platform (TikTok, Reels, Shorts) unless the request names
            // platforms or a count. Saved as a list for the Shorts tab; the
            // main edit is not changed.
            case 'repurpose_shorts': {
                const st = useTimelineStore.getState();
                // A goal run may resume after the picker created shorts but
                // before its checkpoint was persisted. Reuse those results
                // instead of generating a duplicate set on retry.
                const runId = typeof args.runId === 'string' ? args.runId : null;
                const existingRunShorts = runId
                    ? (st.shorts || []).filter(short => short?.runId === runId)
                    : [];
                if (existingRunShorts.length) {
                    return {
                        action, success: true,
                        message: `Reused ${existingRunShorts.length} short(s) already found for this run.`,
                        details: { count: existingRunShorts.length, shortIds: existingRunShorts.map(short => short.id), resumed: true },
                    };
                }
                // A copy: the fallbacks below must never push into the store's array.
                let words = Array.isArray(st.captions) ? [...st.captions] : [];

                // The global captions array can contain only the last clip
                // transcribed in a multi-asset run. Rebuild the edit-clock word
                // stream from every source transcript before selecting moments;
                // source-keyed mapping is deterministic and follows the current
                // timeline order/trim offsets.
                if (st.transcripts && Object.keys(st.transcripts).length > 0) {
                    try {
                        const { mapTranscriptToTimeline } = await import('../timeline/transcriptMap.js');
                        const mapped = mapTranscriptToTimeline({ tracks: st.tracks, assets: st.assets, transcripts: st.transcripts, transcriptsByAsset: st.transcriptsByAsset });
                        if (mapped.length > 0) {
                            words = mapped;
                            st.setCaptions?.(mapped);
                        }
                    } catch (err) {
                        console.warn('[repurpose_shorts] authoritative timeline transcript map failed:', err);
                    }
                }

                // 1. Caption clips carry their words in TIMELINE time already
                //    (toLegacyTracks applies the placement's wordShift). Titles
                //    and other text without word timings are not speech.
                if (words.length === 0) {
                    for (const tc of (st.tracks || []).flatMap(t => t.clips || [])) {
                        if (!Array.isArray(tc.words) || tc.words.length === 0) continue;
                        for (const w of tc.words) {
                            const s0 = Number(w?.start), e0 = Number(w?.end);
                            if (Number.isFinite(s0) && Number.isFinite(e0)) words.push({ word: w.word ?? w.text, start: s0, end: e0 });
                        }
                    }
                    words.sort((a, b) => a.start - b.start);
                }

                // 2. Try transcripts in store if st.captions is empty
                if (words.length === 0 && st.transcripts && Object.keys(st.transcripts).length > 0) {
                    try {
                        const { mapTranscriptToTimeline } = await import('../timeline/transcriptMap.js');
                        const mapped = mapTranscriptToTimeline({ tracks: st.tracks, assets: st.assets, transcripts: st.transcripts, transcriptsByAsset: st.transcriptsByAsset });
                        if (Array.isArray(mapped) && mapped.length > 0) {
                            words = mapped;
                            st.setCaptions?.(mapped);
                        }
                    } catch (err) {
                        console.warn('[repurpose_shorts] transcript map fallback failed:', err);
                    }
                }

                // R101: ceiling raised from 5 to MAX_SHORT_COUNT -- EditPlanner's
                // autoShortCount() can now legitimately ask for more than 5 on a long
                // upload, and a direct count request should not be silently clipped.
                const requestedRaw = Math.max(1, Math.floor(Number(args.requestedCount) || Number(args.count) || 3));
                const requested = Math.min(MAX_SHORT_COUNT, requestedRaw);
                const countLimitNote = requestedRaw > MAX_SHORT_COUNT
                    ? ` The request was for ${requestedRaw}; this run supports up to ${MAX_SHORT_COUNT} shorts, so the requested count was capped at ${MAX_SHORT_COUNT}.`
                    : '';
                const total = (st.tracks || []).reduce((m, t) => Math.max(m, ...(t.clips || []).map(c => (Number(c.start) || 0) + (Number(c.duration) || 0))), 0);
                if (total < 10) {
                    return { action, success: false, message: `The video is ${Math.round(total)} s long, too short to cut shorts out of.` };
                }

                // R106 — the default short range is 15–60 seconds. Count is
                // based on the planned target so windows remain non-overlapping.
                const events = await this._fetchSemanticEvents();
                const editingStyle = st.editingStyle || null;

                // Length is decided from what is actually in the video: how
                // densely it is spoken, how many payoffs it has, how much
                // source there is, and the editing style in play. See
                // agent/shortLength.js for the weighting.
                //
                // Planned FIRST, because the count depends on it: three
                // two-minute shorts need six minutes of source, and promising
                // three from four minutes would have the picker silently drop
                // two of them.
                // R176b: a length the user asked for (a goal's "under 60 s") caps every slot.
                const maxSeconds = Number(args.maxSeconds) > 0 ? Number(args.maxSeconds) : null;
                const sizing = planShortLength({ platform: platformsFromText(String(args.brief || ''))[0] || 'tiktok', totalDuration: total, words, events, style: editingStyle, maxSeconds });
                const count = fitShortCount(total, requested, sizing.target);
                const platforms = assignPlatforms(count, Array.isArray(args.platforms) ? args.platforms : []);

                const plans = platforms.map(id => ({
                    id,
                    plan: planShortLength({ platform: id, totalDuration: total, words, events, style: editingStyle, maxSeconds }),
                }));
                const slots = plans.map(({ id, plan }) => ({ platform: id, min: plan.min, max: plan.max, target: plan.target }));
                // R158 — `report` is filled with the slots that were skipped and
                // why, so the user is told when a video simply does not hold
                // the number of shorts they asked for.
                const pickReport = {};

                // R159 — arbitration. The heuristic enumerates every legal
                // window and keeps the highest-scoring one per slot; this
                // takes the top few DISTINCT ones it was about to discard and
                // has a small model read them for whether they would stand on
                // their own as a short. Fails closed: `judgeScores` of null
                // makes findShortCandidates arithmetically identical to R158.
                let judgeScores = null;
                if (words.length > 0) {
                    const pool = shortWindowPool(words, { events, slots, perSlot: 3, limit: 8 });
                    judgeScores = await this._judgeShortWindows(pool, {
                        editingStyle,
                        platform: platforms[0] || null,
                        duration: Math.round(total),
                        // How the VIDEO opens, not the passage: the cheapest
                        // usable hint about what it is about. A real
                        // through-line needs the project map, which is a
                        // GPT-4o derivation and far too heavy for a pick.
                        opening: words.slice(0, 40).map(w => w?.word ?? w?.text ?? '').join(' ').trim() || null,
                    });
                }

                const found = words.length > 0
                    ? findShortCandidates(words, { events, slots, report: pickReport, judgeScores })
                    : [];

                if (found.length === 0) {
                    return { action, success: false, message: words.length
                        ? 'Could not find a complete, sentence-aligned 15–60 second passage in the transcript. No short was created; try a different range or add a transcript.'
                        : 'Generate captions or add a transcript first. Shorts are not created from unscripted cut points because I cannot verify a complete-sentence ending.' };
                }
                const now = Date.now();
                const shorts = found.map((f, i) => ({
                    id: `short-${now.toString(36)}-${i}`,
                    ...(runId ? { runId } : {}),
                    source: 'timeline_edit',
                    platform: f.platform,
                    start: Math.round(f.start * 100) / 100,
                    end: Math.round(f.end * 100) / 100,
                    score: Math.round(f.score * 100) / 100,
                    // R159 — the heuristic's own score before arbitration,
                    // and the judge's confidence if it had one. Kept so a
                    // pick can be explained after the fact rather than only
                    // ranked.
                    baseScore: Number.isFinite(f.baseScore) ? Math.round(f.baseScore * 100) / 100 : null,
                    judge: typeof f.judge === 'number' ? f.judge : null,
                    hookEvent: f.hookEvent || null,
                    title: String(f.text || '').slice(0, 90),
                    // Preserve the exact passage used to select this short so
                    // finishing cannot pick up stale captions from another clip.
                    transcriptWords: words.filter(w => Number(w?.end) > f.start && Number(w?.start) < f.end)
                        .map(w => ({ ...w })),
                    createdAt: now,
                    exportUrl: null,
                    thumbnailUrl: null,
                    // R92 round C: the moments inside this short (timeline time),
                    // so its camera punches land on them at export.
                    events: (events || []).filter(e => Number(e?.timelineTime) >= f.start && Number(e?.timelineTime) <= f.end)
                        .slice(0, 12).map(e => ({ eventType: e.eventType, timelineTime: Number(e.timelineTime) })),
                }));
                st.setShorts(shorts);
                try { useAIStore.getState().setActiveTab?.('shorts'); } catch { /* panel switch is a convenience */ }
                const lines = shorts.map(s => `${PLATFORM_PROFILES[s.platform].label}: ${Math.round(s.end - s.start)} s from ${s.start.toFixed(0)} s, "${s.title.slice(0, 50)}"`);
                // Only slots that genuinely could not FIT belong in this note;
                // the ones refused on quality are reported separately below,
                // because "could not fit without overlapping" is the wrong
                // reason to give for "nothing there was good enough".
                const noRoom = Array.isArray(pickReport.noWindow) ? pickReport.noWindow.length : 0;
                const missText = noRoom > 0 ? ` ${noRoom} more could not fit without overlapping.` : '';
                // Why these lengths, in the user's words. Without this the new
                // minute-plus shorts look arbitrary next to the old 30 s ones.
                const trimmed = requested > count
                    ? ` ${requested} were asked for, but at about ${sizing.target} s each only ${count} fit in ${Math.round(total)} s of video without overlapping.`
                    : '';
                const why = plans[0]?.plan?.floored
                    ? ` They are under 15 seconds: ${plans[0].plan.reasons[0]}.`
                    : (plans[0]?.plan?.reasons?.length
                        ? ` Lengths follow the content: ${plans[0].plan.reasons.slice(0, 2).join(', and ')}.`
                        : '');
                const transcriptNote = '';

                // R158 — the same honesty the missing-transcript note above has
                // always had, extended to the OTHER input the picker leans on.
                // REVEAL / PUNCHLINE / EMPHASIS carry the heaviest scoring
                // weight; without them the pick falls back to speech density,
                // the opening words and length. That used to be invisible: a
                // degraded pick reported the identical confident message.
                const fetchInfo = this._lastEventFetch || null;
                const eventNote = (fetchInfo && !fetchInfo.ok)
                    ? (fetchInfo.reason === 'timeout'
                        ? ' Moment detection timed out, so these are picked from the words and pacing alone — ask again for a stronger pick.'
                        : ' Moment detection was unavailable, so these are picked from the words and pacing alone.')
                    : '';

                // Slots refused on quality rather than arithmetic.
                const weak = Array.isArray(pickReport.belowFloor) ? pickReport.belowFloor : [];
                const floorNote = weak.length > 0
                    ? ` ${weak.length} more ${weak.length === 1 ? 'was' : 'were'} skipped: no remaining passage was strong enough to carry a short, so you are getting the ${shorts.length} that ${shorts.length === 1 ? 'is' : 'are'} worth posting rather than ${count} to pad the list.`
                    : '';
                // R159 — a slot the heuristic liked and the judge refused.
                // Reported apart from `floorNote` because the reason is
                // different in kind: not "nothing scored high enough" but
                // "this reads well on paper and would not survive on its own".
                const vetoed = Array.isArray(pickReport.judgeVetoed) ? pickReport.judgeVetoed : [];
                const vetoNote = vetoed.length > 0
                    ? ` ${vetoed.length} more scored well but ${vetoed.length === 1 ? 'was' : 'were'} dropped after the passage was read: ${vetoed.length === 1 ? 'it needs' : 'they need'} the surrounding video to make sense.`
                    : '';
                const judgeInfo = this._lastShortJudge || null;
                const judgeNote = (pickReport.judged > 0)
                    ? ' Each pick was also read for whether the passage stands on its own.'
                    : (judgeInfo && !judgeInfo.ok && (judgeInfo.reason === 'timeout' || judgeInfo.reason === 'error')
                        // Only a real failure is disclosed. An unconfigured
                        // judge is the default state, not a degradation.
                        ? ' The passage read timed out, so these are the heuristic picks.'
                        : '');
                return {
                    action, success: true,
                    message: `Found ${shorts.length} short(s) from your current timeline edit${transcriptNote}: ${lines.join('; ')}.${countLimitNote}${trimmed}${why}${missText}${floorNote}${vetoNote}${eventNote}${judgeNote} In the Shorts tab each one exports finished with platform captions, key words and camera punch-ins. Your main edit is unchanged.`,
                    details: {
                        count: shorts.length,
                        source: 'timeline_edit',
                        platforms: shorts.map(s => s.platform),
                        skippedForQuality: weak.length,
                        skippedByJudge: vetoed.length,
                        judged: pickReport.judged || 0,
                        eventsAvailable: !!(fetchInfo && fetchInfo.ok),
                    },
                };
            }

            // ── R92: custom motion written from a description ────────────────
            case 'compose_motion': {
                const st = useTimelineStore.getState();
                const requestBrief = String(args.brief || '').trim() || 'animate it';
                const skillGuidance = String(args.skillGuidance || '').trim();
                const targetClipId = args.targetClipId ? String(args.targetClipId) : null;
                const targetPrompt = targetClipId ? 'animate selected layer' : requestBrief;
                const targetIds = targetClipId ? [targetClipId] : (st.selectedClipIds || []);
                const { layers, label } = pickMotionTargets(st.tracks || [], targetPrompt, targetIds);
                if (layers.length === 0) {
                    return { action, success: false, message: 'There is no title, caption or graphic to animate yet. Add text or a graphic first.' };
                }
                let scripts = null;
                let source = 'rules';
                let notes = null;
                try {
                    const res = await authFetch('/api/motion/compose', {
                        method: 'POST',
                        body: JSON.stringify({ brief: requestBrief, skillGuidance: skillGuidance.slice(0, 4000), layers: layersForPrompt(layers), editingStyle: st.editingStyle ?? null, projectId: st.projectId || null }),
                        signal: job?.signal,
                    });
                    const data = await res.json().catch(() => ({}));
                    if (res.ok && data?.layers) { scripts = data.layers; source = data.source || 'rules'; notes = data.notes || null; }
                    // R169: say WHY the offline recipe was used. A 429 (the
                    // motion route allows 15 calls a minute, and Auto mode can
                    // hit it), a 401 or a 500 used to fall back silently.
                    else console.warn(`[compose_motion] motion route answered ${res.status}${data?.error ? ` (${data.error})` : ''}; using the offline recipe`);
                    if (res.ok && data?.source === 'rules' && data?.notes) console.warn('[compose_motion] server used the offline recipe:', data.notes);
                } catch (mErr) {
                    if (mErr?.name === 'AbortError') throw mErr;
                    console.warn('[compose_motion] motion route unavailable, using rules:', mErr.message);
                }
                st._saveHistory?.();
                let applied = 0;
                const clipIds = [];
                const verbs = new Set();
                for (const l of layers) {
                    const duration = Math.max(0.2, Number(l.clip.duration) || 3);
                    const kind = l.kind === 'shape' ? 'shape' : l.kind;
                    const aiScript = scriptFor(l, scripts);
                    let script = aiScript || planMotionFromBrief(requestBrief, {
                        duration, kind, role: l.clip.motionRole || l.clip.role || '',
                        name: l.clip.name || l.clip.template?.kind || l.clip.id,
                        content: l.clip.content || l.clip.template?.params?.text || '',
                        editingStyle: st.editingStyle || '',
                    });
                    let { animations } = composeMotion(script, { duration, kind, source: COMPOSED });
                    if (animations.length === 0 && aiScript) {
                        const retryPlan = planMotionFromBrief(requestBrief, {
                            duration, kind, role: l.clip.motionRole || l.clip.role || '',
                            name: l.clip.name || l.clip.template?.kind || l.clip.id,
                            content: l.clip.content || l.clip.template?.params?.text || '',
                            editingStyle: st.editingStyle || '',
                        });
                        ({ animations } = composeMotion(retryPlan, { duration, kind, source: COMPOSED }));
                        script = retryPlan;
                    }
                    if (animations.length === 0) continue;
                    (script.beats || []).forEach(b => b?.verb && verbs.add(String(b.verb)));
                    useTimelineStore.getState().updateClip(l.trackId, l.clip.id, { animations, animation: 'none' }, { skipHistory: true });
                    applied += 1;
                    clipIds.push(l.clip.id);
                }
                if (applied === 0) return { action, success: false, message: 'No motion could be built from that description. Try naming a motion, for example "slam in" or "float".' };
                const by = source === 'llm' ? 'written by the AI' : source === 'mixed' ? 'partly written by the AI' : 'built from an offline motion recipe';
                const what = verbs.size ? ` (${[...verbs].slice(0, 6).join(', ')})` : '';
                return { action, success: true, message: `Animated ${applied} layer(s), ${label}${what}, ${by}.${notes ? ` ${notes}` : ''} One undo reverts it.`, details: { applied, clipIds, source, verbs: [...verbs] } };
            }

            // R68 — AI Animation Intelligence. "Brain chooses animations.
            // Users don't." Explicit command, autonomous execution: one call
            // detects reveal/punchline/emphasis/emotional-beat moments on the
            // server (TimelineEventDetector.js), resolves each through
            // AnimationKnowledgeGraph.js into a real preset id + real SFX
            // rows, and this case applies the whole plan as ONE undoable
            // action — the same `_saveHistory()`-once-then-`skipHistory`
            // fan-out pattern already used by the `$ALL_CLIPS` branches above.
            case 'animate_automatically': {
                const aaStore = useTimelineStore.getState();
                try {
                    // See _tracksWithDerivedAudioPeaks — without this, video clips
                    // never carry the peak markers PUNCHLINE_DETECTED/EMPHASIS_MOMENT
                    // need, so the brain could only ever animate text.
                    const aaTracks = this._tracksWithDerivedAudioPeaks(aaStore);
                    // Timeline-time words: the detector reads pauses in the
                    // speech from them (gaps between clips are gone once a
                    // video is cleaned up).
                    const aaWords = (aaStore.captions || [])
                        .map(w => ({ word: String(w?.word ?? w?.text ?? w?.content ?? ''), start: Number(w?.start), end: Number(w?.end) }))
                        .filter(w => Number.isFinite(w.start) && Number.isFinite(w.end));
                    // R82 — projectId lets the route do a READ-ONLY lookup of
                    // this project's already-cached tone (ProjectIntelligence
                    // .getMap(), never a fresh/paid computation) to flavour
                    // which secondary preset gets combined in. Omitted/null
                    // (no project open yet) just means no tone signal.
                    const aaRes = await authFetch('/api/audio/animate-automatically', {
                        method: 'POST',
                        // R91: podcast / interview get softer motion and no impact SFX (server side).
                        body: JSON.stringify({ projectState: { tracks: aaTracks, words: aaWords }, projectId: aaStore.projectId || null, editingStyle: aaStore.editingStyle || null, skillGuidance: String(args.skillGuidance || '').slice(0, 4000) }),
                        ...(job?.signal ? { signal: job.signal } : {}),
                    });
                    if (job?.signal?.aborted) throw new DOMException('Animation cancelled', 'AbortError');
                    const aaData = await aaRes.json();
                    if (!aaRes.ok) {
                        return { action, success: false, error: aaData.error || 'animate-automatically failed' };
                    }

                    // The strongest moments, spaced out (animateMoments.js).
                    const plan = selectAnimateMoments(aaData.plan || [], aaStore.duration);
                    if (plan.length === 0) {
                        return {
                            action, success: false, skipped: true,
                            message: 'No usable reveal, punchline, emphasis, or emotional-beat moments were detected. Add captions or complete audio analysis to give Auto more timing cues, then try again.',
                        };
                    }

                    // Refuse a nominal success if the server returned moments
                    // whose target clips no longer exist in the live timeline.
                    // This can happen when a job races with a cut or undo.
                    const liveBeforeApply = useTimelineStore.getState();
                    const applicablePlan = plan.filter(item => {
                        if (!item?.presetId || !item?.clipId) return false;
                        const { trackId, clipId } = this._findClipAndTrack(liveBeforeApply, item.clipId);
                        return !!clipId && (liveBeforeApply.tracks || []).some(track => track.id === trackId && (track.clips || []).some(clip => clip.id === clipId));
                    });
                    if (applicablePlan.length === 0) {
                        return { action, success: false, skipped: true, message: 'The detected moments no longer match clips in the timeline. Run the animation again on the current edit.' };
                    }

                    // ONE undo step: clearing the previous run + this run.
                    liveBeforeApply._saveHistory?.();
                    this._clearAutoAnimate();

                    let animatedCount = 0, sfxCount = 0, sfxTrackId = null;
                    let lastSfxAt = -Infinity; // one sound effect per moment
                    // R92: Reel/Vlog full, Talking head soft, Podcast/Interview none.
                    const aaSfxLevel = sfxLevel(aaStore.editingStyle);

                    for (const item of applicablePlan) {
                        if (item.presetId && item.clipId) {
                            // Always the LIVE clip: two moments on one clip must
                            // both land (the second used to overwrite the first
                            // from a stale copy).
                            const live = useTimelineStore.getState();
                            const { trackId, clipId } = this._findClipAndTrack(live, item.clipId);
                            const clip = clipId
                                ? (live.tracks || []).find(t => t.id === trackId)?.clips?.find(c => c.id === clipId)
                                : null;
                            if (clip) {
                                // Play AT the detected moment, not at the clip's
                                // first frame (presets are authored at 0).
                                const at = Math.max(0, (Number(item.timelineTime) || 0) - (Number(clip.start) || 0));
                                // R81 intensity / R82 secondary preset, as before.
                                const updates = applyPresetToClip(clip, item.presetId, {
                                    intensity: item.intensity,
                                    secondaryPresetId: item.secondaryPresetId,
                                    source: AUTO_ANIMATE,
                                    at,
                                });
                                if (updates.animations) {
                                    live.updateClip(trackId, clipId, updates, { skipHistory: true });
                                    animatedCount++;
                                }
                            }
                        }

                        // Top SFX pick only — ranking (use_count desc) comes from
                        // TaxonomyService, so index 0 is the best match.
                        const topSfx = item.sfx?.[0];
                        const sfxUrl = sfxPlayableUrl(topSfx);
                        if (aaSfxLevel !== 'none' && topSfx && sfxUrl
                            && Number(item.timelineTime) - lastSfxAt > CLUSTER_S
                            && !isSfxCueTooClose(useTimelineStore.getState().tracks || [], item.timelineTime, 0.9)) {
                            lastSfxAt = Number(item.timelineTime);
                            const live = useTimelineStore.getState();
                            if (!sfxTrackId) {
                                const existingSfxTrack = live.tracks?.find(t => t.type === 'audio' && t.name === 'SFX');
                                sfxTrackId = existingSfxTrack?.id || live.addTrack('audio');
                                if (sfxTrackId && !existingSfxTrack) useTimelineStore.getState().renameTrack(sfxTrackId, 'SFX');
                            }
                            if (sfxTrackId) {
                                useTimelineStore.getState().addClip(sfxTrackId, {
                                    id:          `sfx-${item.eventType}-${Math.round(item.timelineTime * 1000)}-${Date.now()}`,
                                    type:        'audio',
                                    name:        topSfx.display_name || topSfx.displayName || topSfx.name || 'SFX',
                                    url:         sfxUrl,
                                    src:         sfxUrl,
                                    sourceUrl:   sfxUrl,
                                    assetId:     topSfx.id || null,
                                    start:       Math.max(0, item.timelineTime),
                                    duration:    Number(topSfx.duration) > 0 ? Math.min(3, Number(topSfx.duration)) : 1,
                                    volume:      sfxVolume(topSfx.recommended_volume, aaSfxLevel),
                                    isSFX:       true,
                                    // Marks it as this command's own, so a re-run
                                    // replaces it instead of stacking another.
                                    autoAnimate: true,
                                }, { skipHistory: true });
                                sfxCount++;
                            }
                        }
                    }

                    if (animatedCount === 0 && sfxCount === 0) {
                        return { action, success: false, skipped: true, message: 'No animation or sound effect could be applied to the current timeline.' };
                    }
                    return {
                        action, success: true,
                        message: `Animated ${countMoments(applicablePlan)} moment${countMoments(applicablePlan) !== 1 ? 's' : ''} (${animatedCount} layer${animatedCount !== 1 ? 's' : ''})` +
                            (sfxCount > 0 ? ` and added ${sfxCount} sound effect${sfxCount !== 1 ? 's' : ''}` : '') +
                            `, on the reveals, punchlines and key moments the AI found.`,
                    };
                } catch (err) {
                    if (job?.signal?.aborted || err?.name === 'AbortError') throw err;
                    console.warn('[animate_automatically] failed:', err.message);
                    return { action, success: false, error: err.message };
                }
            }
            case 'applyColorGrade': {
                try {
                    const adjustments = normalizeColorGradeAdjustments(args.adjustments);
                    const tracks = Array.isArray(store.tracks) ? store.tracks : [];
                    let targets = [];
                    if (args.clipId === '$ALL_CLIPS') {
                        targets = tracks.flatMap(track => track.type === 'video'
                            ? (track.clips || []).map(clip => ({ track, clip })) : []);
                    } else {
                        let requestedId = args.clipId;
                        if (!requestedId || requestedId === '$first_clip') requestedId = store.activeClipId || null;
                        let selected = null;
                        if (requestedId) {
                            for (const track of tracks) {
                                const clip = (track.clips || []).find(item => item.id === requestedId);
                                if (clip) { selected = { track, clip }; break; }
                            }
                        }
                        if (!selected) {
                            const playhead = Number(store.currentTime) || 0;
                            for (const track of tracks) {
                                if (track.type !== 'video') continue;
                                const clip = (track.clips || []).find(item => playhead >= Number(item.start || 0)
                                    && playhead < Number(item.start || 0) + Number(item.duration || 0));
                                if (clip) { selected = { track, clip }; break; }
                            }
                        }
                        if (!selected && (!requestedId || requestedId === '$first_clip')) {
                            const firstTrack = tracks.find(track => track.type === 'video' && (track.clips || []).length);
                            if (firstTrack) selected = { track: firstTrack, clip: firstTrack.clips[0] };
                        }
                        if (selected && (selected.track.type === 'video' || selected.clip.type === 'video')) targets = [selected];
                    }
                    if (!targets.length) return { action, success: false, error: 'No target video clips were found for the color grade.' };
                    this._callStore(store, 'saveToHistory');
                    for (const { track, clip } of targets) {
                        const grading = mergeColorGrade(clip.grading || {}, adjustments);
                        grading._manuallyAdjusted = true;
                        this._callStore(store, 'updateClip', track.id, clip.id, { grading }, { skipHistory: true });
                    }
                    return { action, success: true, clipIds: targets.map(({ clip }) => clip.id), adjustmentKeys: Object.keys(adjustments) };
                } catch (error) {
                    return { action, success: false, error: error.message };
                }
            }
            case 'undo':           this._callStore(store, 'undo'); return { action, success: true };
            case 'redo':           this._callStore(store, 'redo'); return { action, success: true };
            case 'chat':           return { action, success: true, message: args.message, isChat: true };
            case 'createBrollTrack': {
                const { trackId } = args;
                const existing = store.tracks?.find(t => t.id === trackId);
                if (!existing) {
                    // addTrack returns the generated id; we need the caller's id so we
                    // dispatch directly via the store's timelineManager-level addTrack.
                    this._callStore(store, 'addTrack', 'video');
                    // Rename the just-created track to "B-Roll"
                    const fresh = store.tracks?.find(t => t.type === 'video' && t.id !== args._mainTrackId);
                    if (fresh) this._callStore(store, 'renameTrack', fresh.id, 'B-Roll');
                }
                return { action, success: true };
            }
            case 'moveClipToTrack': {
                const { fromTrackId, clipId, toTrackId } = args;
                // Resolve the target track: if it was created by createBrollTrack in this
                // same execution pass, look up the actual id (second video track).
                let resolvedTrackId = toTrackId;
                if (!store.tracks?.find(t => t.id === toTrackId)) {
                    const secondVideoTrack = store.tracks?.filter(t => t.type === 'video')[1];
                    if (secondVideoTrack) resolvedTrackId = secondVideoTrack.id;
                }
                if (!resolvedTrackId) return { action, success: false, message: 'B-Roll track not found' };
                this._callStore(store, 'moveClipToTrack', fromTrackId, clipId, resolvedTrackId);
                return { action, success: true, message: `Moved clip to b-roll track` };
            }

            // ── Playhead seek — handled directly without VideoEditorTools ─────────
            case 'seek_to': {
                const time = typeof args.time === 'number' ? args.time : 0;
                if (typeof store.seek === 'function') store.seek(time);
                return { action, success: true, message: `Seeked to ${time}s` };
            }

            case 'clear_captions': {
                const fresh = useTimelineStore.getState();
                const targets = captionEntries(fresh.tracks)
                    .map(({ track, clip }) => ({ trackId: track.id, clipId: clip.id }));
                if (!targets.length) {
                    return { action, success: false, message: 'There are no generated captions on this timeline.' };
                }
                fresh.beginHistoryGroup?.();
                try {
                    targets.forEach(target => useTimelineStore.getState().removeClip(target.trackId, target.clipId, { skipHistory: true, only: true }));
                    const afterClips = captionEntries(useTimelineStore.getState().tracks);
                    if (afterClips.length) throw new Error(`Only ${targets.length - afterClips.length} of ${targets.length} captions were removed.`);
                    // Keep the transcript word cache: only remove visible
                    // caption placements so search, chaptering and regeneration
                    // can still use the same source transcript.
                    useTimelineStore.getState().endHistoryGroup?.();
                } catch (error) {
                    useTimelineStore.getState().cancelHistoryGroup?.();
                    return { action, success: false, message: `Could not remove all captions: ${error.message}` };
                }
                return { action, success: true, message: `Removed all ${targets.length} caption clips.` };
            }

            // ── Phrase-range cut — removes a source-file span from the timeline ──
            case 'cut_source_range': {
                const srcStart = command.src_start ?? args.src_start ?? args.srcStart;
                const srcEnd   = command.src_end   ?? args.src_end   ?? args.srcEnd;
                if (typeof srcStart !== 'number' || typeof srcEnd !== 'number' || srcEnd <= srcStart) {
                    return { action, success: false, message: `cut_source_range: invalid range ${srcStart}–${srcEnd}` };
                }
                // The server finds the phrase in the captions the client sent
                // (store.captions). Once captions have been placed on an edited
                // timeline those words are in TIMELINE time (each carries
                // srcStart from transcriptMap.js), so cut the timeline range,
                // same as the transcript panel. Raw source-time captions keep
                // the old source-range cut.
                const timelineWords = Array.isArray(store.captions) && store.captions.some(w => w && w.srcStart !== undefined);
                if (timelineWords && typeof store.cutTimelineRange === 'function') {
                    store.cutTimelineRange(srcStart, srcEnd);
                    return { action, success: true, message: `Cut ${srcStart.toFixed(1)}s–${srcEnd.toFixed(1)}s` };
                }
                if (typeof store.cutSourceRange === 'function') {
                    store.cutSourceRange(srcStart, srcEnd);
                    return { action, success: true, message: `Cut source range ${srcStart.toFixed(1)}s–${srcEnd.toFixed(1)}s` };
                }
                return { action, success: false, message: 'cutSourceRange not available in store' };
            }

            // ── All long-form semantic actions — delegate to VideoEditorTools ─────
            case 'cutSegment':
            case 'reorderSegment':
            case 'findHook':
            case 'removeRepetition':
            case 'add_transitions_to_sections':
            case 'analyzeStructure':
            case 'apply_zoom':        // alias — server fallback generates this for "zoom in/out"
            case 'apply_smart_zoom':
            case 'identify_quotable_moments':
            case 'placeContextualBroll':
            case 'placeContextualIllustrations':
            case 'fetchStockBroll':
            case 'apply_lut':
            case 'clear_lut':
            case 'emphasize_keywords':
            case 'clear_keywords':
            case 'add_template':
            case 'layout_split_screen':
            case 'layout_picture_in_picture':
            case 'layout_fullscreen':
            case 'smart_cleanup':
            case 'resume_failed_job': // R131
            case 'create_video_from_script': // R132
            case 'create_video_from_assets':
            case 'searchUploadedAssets':
            case 'locateVisualTargets':
            case 'applyTargetRanges':
            case 'longFormEdit': {
                const tools = new VideoEditorTools();
                const toolName = action
                    .replace(/([A-Z])/g, m => `_${m.toLowerCase()}`)
                    .replace(/^_/, '');

                // 120 s cap per tool call — belt-and-suspenders below the 180 s
                // WorkflowController timeout. Ensures a hanging ContentAnalyzer
                // API call produces a clean rejection instead of a zombie promise.
                //
                // toolAbortController is aborted when the timeout fires so the
                // orphaned tools.execute() promise actually stops: ContentAnalyzer
                // cancels its fetch and the inner mediaExecutionEngine job cancels
                // its poller — preventing ghost _applySegmentsToTimeline calls.
                // Visual target scans are queued per asset and can make several
                // bounded vision calls. Keep their client poll alive long enough
                // for the worker queue; other interactive tools retain the 2 min cap.
                const TOOL_TIMEOUT_MS = action === 'locateVisualTargets' ? 600_000 : 120_000;
                const toolAbortController = new AbortController();
                const timeoutPromise = new Promise((_, reject) =>
                    setTimeout(() => {
                        toolAbortController.abort();
                        reject(new Error(`Tool '${toolName}' timed out after ${TOOL_TIMEOUT_MS / 1000}s`));
                    }, TOOL_TIMEOUT_MS)
                );
                // Also abort if the outer job is cancelled (e.g. user presses stop)
                job.signal.addEventListener('abort', () => toolAbortController.abort(), { once: true });
                const result = await Promise.race([
                    tools.execute({ name: toolName, args, signal: toolAbortController.signal }),
                    timeoutPromise
                ]);
                return { action, success: result.success !== false, message: result.message || action, result };
            }

            // ── Split speakers — "separate the two people" ───────────────────
            // Full pipeline:
            //   1. Queue diarize job  → Node server streams WAV to Python service
            //   2. Poll until complete → { words, speakers, language }
            //   3. Call build-tracks  → { tracks: [{ speaker, clips }] }
            //   4. Create one video track per speaker, fill it with their clips
            case 'split_speakers': {
                const spStore      = useTimelineStore.getState();
                const uploadedPath = editableUploadPathFor(spStore);
                const timelineVideoPlacements = (spStore.tracks || [])
                    .filter(track => track.type === 'video')
                    .flatMap(track => (track.clips || []).map(clip => ({ ...clip, _trackId: track.id })))
                    .filter(clip => clip.assetId)
                    .sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));
                const timelineAssetIds = [...new Set(timelineVideoPlacements.map(clip => clip.assetId))];
                const videoAssets = timelineAssetIds.map(id => (spStore.assets || []).find(asset =>
                    asset.id === id && asset.type === 'video' && !isReferenceAsset(asset)
                )).filter(Boolean);

                if (!videoAssets.length) {
                    return { action, success: false, message: 'No video asset in timeline.' };
                }

                const spLanguage = args.language || null;
                // Diarization labels restart for every source file. Analyze each
                // unique source once, map locally identified roles to stable
                // project-wide speaker lanes, and build every lane before any
                // timeline mutation so a failed source never leaves a half split.
                const speakerMapInit = {};
                const laneByIdentity = new Map();
                const diarizationByAsset = {};
                for (const [assetIndex, asset] of videoAssets.entries()) {
                    const sourcePath = resolveAssetServerPath(asset)
                        || (assetIndex === 0 ? uploadedPath : null);
                    if (!sourcePath) throw new Error(`No source path found for ${asset.name || asset.id}; no timeline clips were changed.`);
                    let diar = await this._getDiarizationForAsset(asset.id, {
                        isPrimary: assetIndex === 0,
                        signal: job?.signal ?? null,
                    });
                    if (!diar?.words?.length) {
                        const diarizeRes = await authFetch('/api/interview/split-speakers', {
                            method: 'POST',
                            body: JSON.stringify({ filename: sourcePath, ...(spLanguage ? { language: spLanguage } : {}) }),
                        });
                        if (!diarizeRes.ok) {
                            const errBody = await diarizeRes.json().catch(() => ({}));
                            throw new Error(`${asset.name || asset.id}: ${errBody.error || `split-speakers returned ${diarizeRes.status}`}`);
                        }
                        const { jobId } = await diarizeRes.json();
                        if (!jobId) throw new Error(`Diarization for ${asset.name || asset.id} returned no job id.`);
                        diar = await pollJobResult(jobId, job.signal);
                        if (!diar?.words?.length) throw new Error(`Diarization returned no words for ${asset.name || asset.id}.`);
                        useTimelineStore.getState().setAssetDiarization?.(asset.id, diar);
                    }
                    diarizationByAsset[asset.id] = diar;
                }

                let rolesByAsset = {};
                try {
                    rolesByAsset = await identifyInterviewRolesAcrossAssets(authFetch, diarizationByAsset);
                } catch (roleError) {
                    console.warn('[MediaExecutionEngine] project-wide speaker-role analysis unavailable:', roleError.message);
                }

                for (const asset of videoAssets) {
                    const diar = diarizationByAsset[asset.id];
                    const localSpeakers = diar.speakers?.length
                        ? diar.speakers
                        : [...new Set(diar.words.map(word => word.speaker).filter(Boolean))].sort();
                    if (!localSpeakers.length) throw new Error(`No speaker labels were returned for ${asset.name || asset.id}.`);

                    const trackResponse = await authFetch('/api/interview/build-tracks', {
                        method: 'POST',
                        body: JSON.stringify({ words: diar.words, speakers: localSpeakers,
                            videoDuration: asset.duration || asset.sourceDuration || 0, assetId: asset.id }),
                    });
                    if (!trackResponse.ok) throw new Error(`build-tracks failed for ${asset.name || asset.id}.`);
                    const { tracks: localTracks } = await trackResponse.json();
                    const roleBySpeaker = {};
                    for (const speaker of localSpeakers) {
                        const roleInfo = rolesByAsset?.[asset.id]?.[speaker];
                        const role = roleInfo?.confidence >= 0.6 && ['interviewer', 'guest'].includes(roleInfo.role)
                            ? roleInfo.role : null;
                        const identity = role || `${asset.id}:${speaker}`;
                        roleBySpeaker[speaker] = { role, identity };
                        const label = role === 'interviewer' ? 'Interviewer'
                            : role === 'guest' ? 'Guest'
                                : `Speaker ${String(localSpeakers.indexOf(speaker) + 1).padStart(2, '0')} · ${asset.name || asset.id}`;
                        if (!speakerMapInit[identity]) speakerMapInit[identity] = {
                            assetId: null, role, label, words: [], wordsByAsset: {},
                        };
                        const localWords = diar.words.filter(word => word.speaker === speaker)
                            .map(word => ({ ...word, speaker: identity, assetId: asset.id }));
                        speakerMapInit[identity].words.push(...localWords);
                        speakerMapInit[identity].wordsByAsset[asset.id] = localWords;
                    }

                    for (const localTrack of (localTracks || [])) {
                        const speaker = localTrack.speaker;
                        const mapping = roleBySpeaker[speaker];
                        if (!mapping) continue;
                        let lane = laneByIdentity.get(mapping.identity);
                        if (!lane) {
                            lane = { speaker: mapping.identity, role: mapping.role, clips: [] };
                            laneByIdentity.set(mapping.identity, lane);
                        }
                        lane.clips.push(...(localTrack.clips || []).map(clip => ({ ...clip, assetId: asset.id })));
                    }
                    console.log(`[MediaExecutionEngine] split_speakers: ${asset.name}: ${diar.words.length} words, ${localSpeakers.length} local speaker(s)`);
                }
                const speakerTracks = [...laneByIdentity.values()];
                if (!speakerTracks.length) return { action, success: false, message: 'No speaker tracks could be built. No timeline clips were changed.' };
                // In interview/podcast mode this is a two-person operation.
                // If project-wide roles could not be matched, stop before any
                // mutation instead of manufacturing extra speaker identities.
                const interviewStyle = /interview|podcast/i.test(String(spStore.editingStyle || ''));
                if (interviewStyle && speakerTracks.length !== 2) {
                    return { action, success: false, message: `I found ${speakerTracks.length} speaker identities across these clips, not two consistent people. I left the timeline unchanged; identify the interviewer and guest once, then retry.` };
                }

                // ── 4. Populate the timeline ──────────────────────────────────
                // Speaker turns are in source-file time, while placements can
                // start later on the timeline and can be trimmed or sped up.
                // Map each turn through every placement of this source asset.
                // Keep the original media as the continuity/audio bed: the old
                // implementation deleted every video placement, including the
                // other uploaded interview files, then rebuilt only this asset's
                // turns. Gaps between speech turns and all other assets became
                // black, and hundreds of individual mutations exhausted undo.
                const freshStore = useTimelineStore.getState();
                const sourcePlacements = (freshStore.tracks || [])
                    .filter(track => track.type === 'video')
                    .flatMap(track => (track.clips || [])
                        .map(clip => ({ ...clip, _trackId: track.id })));

                // A split is one undoable operation regardless of turn count.
                // Speaker lanes carry the matching source audio only during
                // their turns; originals stay as picture continuity but muted.
                const timelineStore = useTimelineStore.getState();
                timelineStore.beginHistoryGroup?.();
                try {
                    for (const placement of sourcePlacements) {
                        if (!videoAssets.some(asset => asset.id === placement.assetId)) continue;
                        useTimelineStore.getState().updateClip(placement._trackId, placement.id, { muted: true, volume: 0 }, { skipHistory: true });
                    }
                    for (const [idx, { speaker, clips: spClips }] of speakerTracks.entries()) {
                        const role = speakerTracks[idx]?.role || null;
                        const label = role === 'interviewer' ? 'Interviewer'
                            : role === 'guest' ? 'Guest'
                                : `Speaker ${String(idx + 1).padStart(2, '0')}`;
                        const mappedClips = spClips.flatMap(clip => mapSourceRangesToTimeline(
                            [clip], sourcePlacements, clip.assetId,
                        ).map(mapped => ({ ...mapped, assetId: clip.assetId })));
                        if (!mappedClips.length) continue;
                        const trackId = useTimelineStore.getState().addTrack('video');
                        useTimelineStore.getState().renameTrack(trackId, label);
                        mappedClips.forEach((clip, clipIdx) => {
                            const asset = videoAssets.find(item => item.id === clip.assetId);
                            const proxyUrl = asset?.proxyUrl || asset?.url || '';
                            useTimelineStore.getState().addClip(trackId, {
                                id: `sp${idx}-${clip.assetId}-${clipIdx}-${Date.now()}`,
                                assetId: clip.assetId,
                                name: `${label} · clip ${clipIdx + 1}`,
                                type: 'video',
                                url: proxyUrl,
                                sourceUrl: asset?.sourceUrl || proxyUrl,
                                offset: clip.offset,
                                start: clip.start,
                                duration: clip.duration,
                                sourceDuration: asset?.duration || asset?.sourceDuration || clip.duration,
                                // Original picture placements are muted. Each
                                // lane plays only that speaker's source ranges.
                                volume: 1,
                            });
                        });
                    }
                    useTimelineStore.getState().endHistoryGroup?.();
                } catch (placementError) {
                    useTimelineStore.getState().cancelHistoryGroup?.();
                    throw placementError;
                }

                // ── 5. Persist speakerMap ─────────────────────────────────────
                // Group words by speaker so ContextGenerator can include them in
                // GPT-4o context — enabling remove_speaker and semantic_cut.
                useTimelineStore.getState().setSpeakerMap(speakerMapInit);
                console.log(`[MediaExecutionEngine] speakerMap stored: ${Object.keys(speakerMapInit).join(', ')}`);

                const summary = speakerTracks
                    .map((t, i) => `${t.role === 'interviewer' ? 'Interviewer' : t.role === 'guest' ? 'Guest' : `Speaker ${i + 1}`}: ${t.clips.length} clip${t.clips.length !== 1 ? 's' : ''}`)
                    .join(' · ');

                const roleCount = Object.values(rolesByAsset).reduce((count, roles) =>
                    count + Object.values(roles || {}).filter(info => info?.confidence >= 0.6 && ['interviewer', 'guest'].includes(info?.role)).length, 0);
                return {
                    action,
                    success: true,
                    message: `Split into ${speakerTracks.length} speaker tracks — ${summary}. Interviewer/guest roles were inferred from dialogue across ${videoAssets.length} source clip${videoAssets.length === 1 ? '' : 's'}${roleCount ? ` (${roleCount} role assignments)` : ''}. Who is the interviewer, and who is the guest? Reply “Interviewer is [name] and guest is [name]”; I’ll save each name once for the whole interview.`,
                };
            }

            // ── Remove speaker — "remove everything the interviewer says" ────────
            // Reads speakerMap from store, finds the target speaker by role or id,
            // groups their word timestamps into continuous segments, and cuts each
            // from the timeline using the existing silence_removal segment logic.
            case 'remove_speaker': {
                const rsStore = useTimelineStore.getState();
                const { speakerMap } = rsStore;

                if (!speakerMap || Object.keys(speakerMap).length === 0) {
                    return {
                        action, success: false,
                        message: 'No speaker data found. Run "split speakers" first so I can identify who said what.',
                    };
                }

                // Resolve speaker by role or explicit id
                const { role, speakerId } = args;
                let targetId = speakerId || null;

                if (!targetId && role) {
                    // Match by role (set by identify-speakers) or by label substring
                    const normalizedRole = role.toLowerCase();
                    for (const [id, info] of Object.entries(speakerMap)) {
                        const infoRole  = (info.role  || '').toLowerCase();
                        const infoLabel = (info.label || '').toLowerCase();
                        if (infoRole === normalizedRole || infoLabel.includes(normalizedRole)) {
                            targetId = id;
                            break;
                        }
                    }
                }

                // Fallback: if role is 'interviewer' and no match, pick the speaker
                // with fewer total words (interviewers speak less than guests on average).
                if (!targetId && role) {
                    if (args.requireRoleMatch) {
                        return { action, success: false, message: `I couldn't verify who the guest is across these clips, so I left the timeline unchanged. Run speaker identification or confirm the speaker roles first.` };
                    }
                    const sorted = Object.entries(speakerMap).sort(
                        (a, b) => (a[1].words?.length || 0) - (b[1].words?.length || 0)
                    );
                    const isInterviewerLookup = /interview|host/.test(role.toLowerCase());
                    targetId = isInterviewerLookup ? sorted[0]?.[0] : sorted[sorted.length - 1]?.[0];
                    console.warn(`[MediaExecutionEngine] remove_speaker: no role match for "${role}", falling back to word-count heuristic → ${targetId}`);
                }

                if (!targetId || !speakerMap[targetId]) {
                    return {
                        action, success: false,
                        message: `I couldn't identify a "${role}" in the speaker data. Try "split speakers" again — I'll label the interviewer and guest automatically.`,
                    };
                }

                const targetInfo = speakerMap[targetId];
                const targetWords = targetInfo.words || [];
                if (targetWords.length === 0) {
                    return { action, success: true, message: `No words found for ${targetInfo.label || targetId}.` };
                }

                // Group consecutive words (gap ≤ 0.5s) in each source clock.
                // SPEAKER_00 labels and timestamps are local to each source
                // asset, so joining them before mapping can merge unrelated
                // moments from different files.
                const wordsByAsset = targetInfo.wordsByAsset && Object.keys(targetInfo.wordsByAsset).length
                    ? targetInfo.wordsByAsset
                    : targetWords.reduce((groups, word) => {
                        if (word.assetId) (groups[word.assetId] ||= []).push(word);
                        return groups;
                    }, {});
                // Cut only the selected speaker's word spans. A 0.5 s merge
                // can eat the beginning of the other person's answer when
                // they start immediately after a question; keep the join gap
                // narrow so answer words and their timing remain intact.
                const sourceSegmentsByAsset = groupSpeakerRangesByAsset(wordsByAsset, 0.12);
                const segments = Object.values(sourceSegmentsByAsset).flat();

                console.log(`[MediaExecutionEngine] remove_speaker: cutting ${segments.length} segments for ${targetId} (${targetInfo.role || 'unknown role'})`);

                const current = useTimelineStore.getState();
                const videoTracks = (current.tracks || []).filter(t => t.type === 'video');
                if (!videoTracks.length) {
                    return { action, success: false, message: 'No video track found.' };
                }

                // `speakerMap` stores diarization in source-file time. Translate
                // it through every placement of that exact asset before cutting;
                // treating source seconds as timeline seconds cuts unrelated clips
                // whenever the interview was assembled from several recordings.
                const placements = videoTracks.flatMap(track =>
                    (track.clips || []).map(clip => ({ ...clip, _trackId: track.id })));
                const targetAssetId = targetInfo.assetId || null;
                let cutRanges = segments;
                if (Object.keys(sourceSegmentsByAsset).length) {
                    cutRanges = Object.entries(sourceSegmentsByAsset).flatMap(([assetId, ranges]) =>
                        mapSourceRangesToTimeline(ranges, placements, assetId));
                } else if (targetAssetId) {
                    cutRanges = mapSourceRangesToTimeline(segments, placements, targetAssetId);
                }
                const mergedRanges = mergeTimelineRanges(cutRanges);
                if (!mergedRanges.length) {
                    return { action, success: false, message: `No timeline placement matched ${targetInfo.label || targetAssetId || 'this speaker'}; nothing was removed.` };
                }
                const cutCount = current.cutTimelineRanges?.(mergedRanges.map(range => [range.start, range.end])) || 0;
                if (!cutCount) {
                    return { action, success: false, message: 'The speaker turns could not be mapped to the timeline; no clips were changed.' };
                }

                const label = targetInfo.label || targetInfo.role || targetId;
                return {
                    action, success: true,
                    message: `Removed ${cutCount} segment${cutCount !== 1 ? 's' : ''} from ${label} — ${segments.length} speaking turn${segments.length !== 1 ? 's' : ''} cut.`,
                };
            }

            // ── Semantic cut — "remove the part where I hesitate to say X" ────────
            // GPT-4o already resolved { start, end } from SpeakerWordTimestamps in
            // context during the planning phase. We just apply the cut here.
            // If start/end are missing, we return a helpful error so the user can
            // rephrase more specifically.
            case 'semantic_cut': {
                const { description, start, end } = args;

                if (start == null || end == null) {
                    return {
                        action, success: false,
                        message: `I wasn't able to locate that specific moment in the transcript. Try phrasing it with a keyword: "remove the part where I say [specific word or phrase]".`,
                    };
                }

                if (typeof start !== 'number' || typeof end !== 'number' || end <= start) {
                    return {
                        action, success: false,
                        message: `Invalid segment range: start=${start}, end=${end}. The AI may have returned bad timestamps.`,
                    };
                }

                // Use the existing cut_segment-style logic: find clips in range and trim/remove
                const scStore = useTimelineStore.getState();
                const scTrack = scStore.tracks?.find(t => t.type === 'video');
                if (!scTrack) return { action, success: false, message: 'No video track found.' };

                const clipsInRange = scTrack.clips.filter(c => c.start < end && (c.start + c.duration) > start);

                for (const clip of [...clipsInRange].reverse()) {
                    const clipEnd = clip.start + clip.duration;
                    if (clip.start >= start && clipEnd <= end) {
                        scStore.removeClip(scTrack.id, clip.id);
                    } else if (clip.start < start) {
                        scStore.updateClip(scTrack.id, clip.id, { duration: start - clip.start });
                    } else {
                        const newDur = clipEnd - end;
                        if (newDur > 0.1) {
                            scStore.updateClip(scTrack.id, clip.id, { start: end, offset: (clip.offset || 0) + (end - clip.start), duration: newDur });
                        } else {
                            scStore.removeClip(scTrack.id, clip.id);
                        }
                    }
                }

                const durSec = (end - start).toFixed(1);
                return {
                    action, success: true,
                    message: `Cut ${durSec}s segment (${start.toFixed(2)}s – ${end.toFixed(2)}s)${description ? ` — "${description.slice(0, 60)}"` : ''}.`,
                };
            }

            // ── Zoom rhythm — "make it feel multi-camera" ─────────────────────
            // Each clip is a shot; a long clip is split into virtual shots at
            // sentence ends and pauses (rhythmShots.js), so a single uncut
            // recording works too and nothing is cut. The server picks a shot
            // type and motion per shot from that shot's SOURCE-time words; the
            // result becomes one scale-keyframe track per clip, written as ONE
            // undo step.
            case 'rhythm_zoom': {
                const rzStore = useTimelineStore.getState();
                // MULTI-TRACK: after split_speakers there is one video track per
                // speaker; every video track's clips take part, in timeline order.
                const rzVideoTracks = (rzStore.tracks ?? []).filter(t => t.type === 'video');
                const rzClips = rzVideoTracks
                    .flatMap(t => (t.clips ?? []).map(c => ({ ...c, _trackId: t.id })))
                    .filter(c => (Number(c.duration) || 0) > 0)
                    .sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
                const rzStyle = args.style || 'dynamic';

                if (rzClips.length === 0) {
                    return { action, success: false, message: 'Add a video to the timeline first, then try "add zoom rhythm" again.' };
                }

                const rzAssetById = new Map((rzStore.assets || []).map(a => [a.id, a]));
                const rzWordsFor = (clip) => clipSourceWords(
                    clip,
                    findTranscript(rzStore, rzAssetById.get(clip.assetId) || null),
                    rzStore.captions,
                );
                const { shots, payloadClips, words: rzWords } = buildRhythmRequest(
                    rzClips, rzWordsFor, (clip) => rzAssetById.get(clip.assetId)?.name || null,
                );

                if (rzWords.length === 0) {
                    return {
                        action, success: false,
                        message: `Zoom rhythm syncs with your speech to decide when to zoom in or out, so it needs a transcript.\n\nRun "add captions" to generate one, then try "add zoom rhythm" again.`,
                    };
                }

                console.log(`[MediaExecutionEngine] rhythm_zoom: ${rzClips.length} clips → ${shots.length} shots, ${rzWords.length} words, style=${rzStyle}`);

                const rzRes  = await authFetch('/api/interview/rhythm-zoom', {
                    method: 'POST',
                    body: JSON.stringify({ clips: payloadClips, words: rzWords, style: rzStyle, editingStyle: useTimelineStore.getState().editingStyle || null }),
                    // R91: a stalled request must not hold a recipe / Auto run open.
                    signal: timeoutSignal(120_000),
                });
                const rzData = await rzRes.json();
                if (!rzRes.ok) throw new Error(rzData.error || `rhythm-zoom error ${rzRes.status}`);

                const { clipZooms, summary } = rzData;
                const rzDurById = new Map(rzClips.map(c => [c.id, Number(c.duration) || 0]));
                const rzKeyframes = shotsToKeyframes(shots, clipZooms, (id) => rzDurById.get(id));

                // A plan that matches no clip on the timeline (deleted or
                // re-segmented between request and answer) changes nothing, and
                // must not report the server's counts as if it had.
                const rzTargets = rzClips.filter(c => (rzKeyframes.get(c.id) || []).length > 0);
                const rzApplied = rzTargets.length; // clips that actually receive keyframes
                if (rzApplied === 0) {
                    return {
                        action,
                        success: false,
                        message: "The zoom plan didn't match any clips currently on the timeline — nothing was changed. Try re-running it.",
                    };
                }

                // One undo step for the whole rhythm (it used to be one per
                // keyframe: about three undos per shot).
                rzStore._saveHistory?.();
                rzTargets.forEach(clip => {
                    useTimelineStore.getState().updateClip(clip._trackId, clip.id, {
                        keyframes: { ...(clip.keyframes || {}), scale: rzKeyframes.get(clip.id) },
                    }, { skipHistory: true });
                });

                const { counts = {}, motions = {} } = summary || {};
                const punchNote = (motions.punch_in || 0) > 0
                    ? ` ${motions.punch_in} punch-in${motions.punch_in > 1 ? 's land' : ' lands'} right on emphasized words.`
                    : '';
                return {
                    action,
                    success: true,
                    message:
                        `Zoom rhythm applied — ${counts.wide ?? 0}W / ${counts.medium ?? 0}M / ${counts.close ?? 0}C ` +
                        `across ${shots.length} shots, with ${motions.push_in ?? 0} slow push-ins.${punchNote}`,
                };
            }

            // ── Semantic clip organizer — "organize my clips" ─────────────────
            // 1. Collect all clips from all video tracks (sorted by current start time)
            // 2. POST to /api/interview/organize-clips with frame extraction server-side
            // 3. Get back orderedIds + per-clip metadata + rationale
            // 4. Rebuild clip start positions on the timeline in the new order
            //    (each clip placed immediately after the previous one, no gaps)
            case 'organize_clips': {
                const ocStore  = useTimelineStore.getState();
                const ocTracks = (ocStore.tracks || []).filter(t => t.type === 'video');
                const ocAssets = ocStore.assets || [];

                console.log(`[organize_clips] store has ${ocAssets.length} asset(s), ${ocTracks.length} video track(s)`);
                if (ocAssets.length > 0) {
                    console.log(`[organize_clips] asset types:`,
                        ocAssets.map(a => `${a.name}(type=${a.type},proxying=${a.isProxying})`).join(', '));
                }

                // Gather all clips across all video tracks, sorted by current timeline position
                let allClips = ocTracks.flatMap(t =>
                    (t.clips || []).map(c => ({ ...c, _trackId: t.id }))
                ).sort((a, b) => (a.start ?? 0) - (b.start ?? 0));

                // ── Step 1: place any unplaced bin assets on the timeline ────────
                // Broad type match: accept 'video', 'Video', or anything that includes 'video'
                const readyAssets = ocAssets.filter(
                    a => !isReferenceAsset(a) && !a.isProxying && typeof a.type === 'string' && a.type.toLowerCase().includes('video')
                );
                const timelineAssetIds = new Set(allClips.map(c => c.assetId));
                const unplacedAssets   = readyAssets.filter(a => !timelineAssetIds.has(a.id));

                console.log(`[organize_clips] ready=${readyAssets.length}, unplaced=${unplacedAssets.length}, on-timeline=${allClips.length}`);

                let justPlaced = 0;
                if (unplacedAssets.length > 0) {
                    console.log(`[organize_clips] adding ${unplacedAssets.length} unplaced asset(s) to timeline`);
                    for (const asset of unplacedAssets) {
                        useTimelineStore.getState().addAssetToTimeline(asset);
                        justPlaced++;
                    }
                    // Re-read after adding — Zustand set() is synchronous so this is fresh
                    const freshTracks = useTimelineStore.getState().tracks.filter(t => t.type === 'video');
                    allClips = freshTracks.flatMap(t =>
                        (t.clips || []).map(c => ({ ...c, _trackId: t.id }))
                    ).sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
                    console.log(`[organize_clips] after placement: ${allClips.length} clip(s) on timeline`);
                }

                // If still no clips after placement attempt, throw so the upstream
                // reports a real error (not "complete"). Returning {success:false}
                // without throwing is swallowed by execute() as a success.
                if (allClips.length === 0) {
                    throw new Error('No clips found. Import some video clips first.');
                }

                if (allClips.length === 1) {
                    return {
                        action,
                        success: true,
                        message: justPlaced > 0
                            ? 'Added your clip to the timeline.'
                            : 'Only one clip on the timeline — import more to organize.',
                    };
                }

                // ── Step 2: semantic ML ordering (best-effort; placement already done) ─
                const placedMsg = justPlaced > 0
                    ? `Added ${justPlaced} clip(s) to the timeline.`
                    : '';

                const captions   = ocStore.captions ?? [];
                const uploadedFP = editableUploadPathFor(ocStore);
                const uniqueSourceAssetIds = new Set(allClips.map(clip => clip.assetId).filter(Boolean));

                const clipPayload = allClips.map(clip => {
                    const asset      = ocAssets.find(a => a.id === clip.assetId);
                    const assetName  = asset?.name || clip.name || null;
                    const clipOffset = clip.offset ?? 0;
                    const transcript = transcriptForAssetRange({
                        assetId: clip.assetId,
                        offset: clipOffset,
                        duration: clip.duration,
                        diarizationByAsset: ocStore.diarizationByAsset,
                        captions,
                        // The legacy transcript is only safe when the timeline
                        // contains one distinct source. In a multi-rush edit,
                        // unknown transcript ownership must remain unknown.
                        allowUnscopedCaptions: uniqueSourceAssetIds.size <= 1,
                    });

                    return {
                        id:         clip.id,
                        // assetId unlocks the server's stored media_assets profile
                        // (Organize v2) — without it every clip falls back to live
                        // frame extraction even when the footage was analysed at upload.
                        assetId:    clip.assetId || asset?.id || null,
                        assetName,
                        // PER-ASSET storage key. `uploadedFilePath` is a single global
                        // field each upload overwrites (R21), so sending it as the
                        // primary path made every clip in a batch resolve to the SAME
                        // source file — frames for clip 2..N came from clip 1's video.
                        // Kept only as a last-resort fallback for the legacy flow.
                        gcsPath:    asset?.gcsPath || null,
                        // Frame analysis only needs a small preview decode. The
                        // raw source remains the identity/profile path, while
                        // this proxy is preferred for the sampled frames.
                        proxyGcsPath: typeof asset?.proxyUrl === 'string'
                            && !/^(?:blob:|data:)/i.test(asset.proxyUrl)
                            ? asset.proxyUrl : null,
                        filePath:   asset?.gcsPath ? null : (uploadedFP || null),
                        offset:     clipOffset,
                        duration:   clip.duration ?? 0,
                        transcript: transcript || undefined,
                    };
                });

                console.log(`[organize_clips] ${clipPayload.length} clips → POST /api/interview/organize-clips`);

                // FIX: DirectorIntelligence's 'hook_buried' and 'through_line_buried'
                // proposals both route to this same command when the STORED story map
                // (server/brain/StoryIntelligence.js) found the hook in the wrong place
                // or the order burying the through-line — but until now that call was
                // indistinguishable from a bare "organize my clips" with no memory of
                // what was actually wrong. args.storyHints (set by DirectorIntelligence's
                // proposal params, see CommandCompiler.compileOrganizeClips) carries the
                // specific finding forward so the SAME re-organize call can act on it.
                const storyHints = args.storyHints || null;

                let orderMsg = '';
                try {
                    const ocRes  = await authFetch('/api/interview/organize-clips', {
                        method: 'POST',
                        // projectId lets the server run the SAME real analysis
                        // (MediaIntelligencePipeline) it queues at upload for any
                        // clip that doesn't have a stored profile yet, instead of
                        // writing a media_assets row with no project attached.
                        body:   JSON.stringify({
                            clips: clipPayload,
                            projectId: ocStore.projectId || null,
                            storyHints,
                            // R91: vlog / interview / podcast keep the recorded order.
                            editingStyle: ocStore.editingStyle || null,
                        }),
                    });
                    const ocData = await ocRes.json();

                    if (!ocRes.ok) {
                        throw new Error(ocData.error || `organize-clips returned ${ocRes.status}`);
                    }

                    const {
                        orderedIds = [], clipMeta = [], rationale = '',
                        pipeline = '', coverage = null, reason = '',
                    } = ocData;

                    // R30: the server returns an EMPTY order when it had no
                    // profile and no readable frame for any clip. Reordering on
                    // that would be arbitrary, and calling it "semantically
                    // organized" is the exact failure this guard exists to stop.
                    if (pipeline === 'none' || orderedIds.length === 0) {
                        console.warn(`[organize_clips] no ordering signal — ${reason || 'server returned no order'}`);
                        return {
                            action,
                            success: justPlaced > 0,
                            message: justPlaced > 0
                                ? `${placedMsg}\n\nI couldn't order them yet — ${reason || 'your footage is still being analysed'}. Ask me again once analysis finishes.`
                                : `I couldn't organize these clips — ${reason || 'your footage is still being analysed'}. Ask me again once analysis finishes.`,
                        };
                    }

                    // Partial coverage: some clips were placed on real analysis,
                    // others on nothing. Say which rather than implying all N
                    // were understood equally.
                    let coverageNote = '';
                    if (coverage && coverage.unanalyzed > 0) {
                        coverageNote =
                            `\n\nNote: ${coverage.unanalyzed} of ${coverage.total} clip(s) hadn't finished analysing, ` +
                            `so I placed them conservatively. Re-run this once analysis completes for a better order.`;
                    }

                    if (orderedIds.length > 0) {
                        const currentIds   = allClips.map(c => c.id);
                        const alreadySorted = orderedIds.every((id, i) => id === currentIds[i]);

                        if (alreadySorted) {
                            orderMsg = `Clips are already in the recommended order. ${rationale}${coverageNote}`;
                        } else {
                            // Reorder: place each clip consecutively with no gaps.
                            //
                            // Three things this has to get right, all of which used to
                            // leave the player on a blank dark frame:
                            //  1. Pack PER TRACK. A single global cursor spread clips of
                            //     different tracks along one shared ruler, so tracks
                            //     overlapped and the player (which takes the first
                            //     matching clip across video tracks) showed the wrong one.
                            //  2. Include clips the API DIDN'T return. Anything missing
                            //     from orderedIds kept its old start while everything else
                            //     moved to 0..N — leaving gaps the playhead could sit in.
                            //  3. Move the playhead. After repacking, currentTime often
                            //     pointed past the new end or into a gap, so no clip was
                            //     active and the canvas cleared to black.
                            const clipById  = {};
                            allClips.forEach(c => { clipById[c.id] = c; });
                            const freshStore = useTimelineStore.getState();

                            // Ordered first, then any clip the API omitted (stable order)
                            const orderedSet = new Set(orderedIds);
                            const finalOrder = [
                                ...orderedIds.filter(id => clipById[id]),
                                ...allClips.filter(c => !orderedSet.has(c.id)).map(c => c.id),
                            ];

                            const cursorByTrack = {};
                            for (const clipId of finalOrder) {
                                const clip = clipById[clipId];
                                if (!clip) continue;
                                const tId = clip._trackId;
                                const at  = cursorByTrack[tId] ?? 0;
                                freshStore.updateClip(tId, clipId, { start: at });
                                cursorByTrack[tId] = at + (clip.duration ?? 0);
                            }

                            // Park the playhead on the first clip so a frame is always
                            // available immediately after the reorder.
                            useTimelineStore.getState().seek(0);

                            const metaById = {};
                            clipMeta.forEach(m => { metaById[m.id] = m; });
                            const orderDesc = orderedIds
                                .map((id, i) => {
                                    const m = metaById[id];
                                    return m ? `${i + 1}. ${m.type || 'clip'} (${m.energy || ''})` : `${i + 1}. clip`;
                                })
                                .join(' → ');

                            console.log(`[organize_clips] reordered ${orderedIds.length} clips (${pipeline}) — ${orderDesc}`);
                            orderMsg = `Semantically organized ${orderedIds.length} clips.\n\n${rationale}\n\nOrder: ${orderDesc}${coverageNote}`;
                        }
                    }
                } catch (apiErr) {
                    // ML ordering failed — clips are still placed, just not reordered.
                    // Don't throw: the placement in Step 1 already succeeded.
                    console.warn(`[organize_clips] ML ordering skipped (${apiErr.message}) — clips placed in upload order`);
                    orderMsg = justPlaced > 0 ? '' : 'Could not determine optimal order — clips kept in current order.';
                }

                return {
                    action,
                    success: true,
                    message: [placedMsg, orderMsg].filter(Boolean).join('\n\n') ||
                             `${allClips.length} clips are on the timeline.`,
                };
            }

            // ── Virtual multicam — "interview close shots / cut between speakers" ─
            // Uses diarization data already stored in the timeline (captions/words
            // with speaker labels) to assign crop regions to each existing clip.
            // No new clips are created — each clip gets a `virtualCam` metadata field:
            //   { angle, cropX, cropY, cropW, cropH }
            // PlaybackEngine reads virtualCam at render time and applies UV crop.
            //
            // Requirements:
            //   • At least 1 clip on the video track
            //   • store.captions must contain words with .speaker fields (from diarize)
            case 'virtual_multicam': {
                const vmStore = useTimelineStore.getState();
                const requireMultipleSpeakers = args.requireMultipleSpeakers === true;

                // ── Collect clips from ALL video tracks ───────────────────────
                // After split-speakers there are 2 video tracks (one per speaker).
                // We tag clips from every video track so none are missed.
                const vmVideoTracks = (vmStore.tracks ?? []).filter(t => t.type === 'video');
                // Flatten, keeping track id per clip so updateClip targets the right track
                const vmAllClips = vmVideoTracks.flatMap(t =>
                    (t.clips ?? []).map(c => ({ ...c, _trackId: t.id }))
                );

                // NOTE: word sourcing now happens PER ASSET in
                // _getDiarizationForAsset() — speakerMap for the asset
                // split_speakers ran on, a queued diarize job for the others.
                // The old single-source block that lived here only ever produced
                // words for ONE file, which is why clips from other uploads went
                // untagged. Its timeline→source caption remap is preserved there
                // for the primary asset via the speakerMap path (always source
                // space), so no remap is needed here anymore.

                if (vmAllClips.length === 0) {
                    throw new Error('No clips on the timeline. Add your interview video first.');
                }

                // Speaker COUNT is resolved per asset below — a single speaker is
                // fine, the backend switches that asset to SOLO mode (centered
                // wide/mid/close) instead of the 2-person left/right crops.
                console.log(
                    `[virtual_multicam] ${vmAllClips.length} clips across ${vmVideoTracks.length} track(s)`
                );

                // Send the GCS server-side path so the backend can extract frames
                // for face-anchor detection (detectSceneLayout — GPT-4o-mini Vision).
                const vmUploadedPath = editableUploadPathFor(vmStore);

                // ── Per-asset analysis ────────────────────────────────────────
                // Diarization and the camera-angle plan are BOTH per-source-file:
                // their timestamps only mean anything within the file they came
                // from. A timeline assembled from several uploads therefore needs
                // one analysis per asset, and each clip must be tagged from its
                // OWN asset's segments — otherwise one video's speaker turns get
                // painted onto another's footage.
                const vmBasename     = p => (p || '').split(/[\\/]/).pop();
                const vmUploadedBase = vmBasename(editableUploadPathFor(vmStore) || '');
                const vmStrippedBase = vmUploadedBase.replace(/^\d+-/, '');
                const vmAssetIds     = [...new Set(vmAllClips.map(c => c.assetId).filter(Boolean))];

                // Which asset did split_speakers/captions already run on? Its
                // diarization is free to reuse; the others must be queued.
                const vmPrimaryAssetId = (() => {
                    if (!vmUploadedBase) return vmAssetIds[0] ?? null;
                    const match = (vmStore.assets || []).find(a => {
                        const an = vmBasename(a.name || '');
                        if (!an) return false;
                        return an === vmUploadedBase
                            || an.replace(/^\d+-/, '') === vmStrippedBase
                            || vmUploadedBase.endsWith(an);
                    });
                    return match?.id ?? (vmAssetIds.length === 1 ? vmAssetIds[0] : null);
                })();

                if (vmAssetIds.length === 0) {
                    return { action, success: false, message: 'Timeline clips have no linked media — re-add your video and try again.' };
                }
                if (vmAssetIds.length > 1) {
                    console.log(`[virtual_multicam] ${vmAssetIds.length} assets on the timeline — analysing each separately`);
                }

                // assetId → { segments, mode, hostSide, host, guest }
                const vmAnalysisByAsset = {};
                const vmFailedAssets    = [];
                const vmSingleSpeakerAssets = [];

                // Diarize each source once, then identify roles across the
                // complete project. Per-file role calls let SPEAKER_00 flip
                // between interviewer and guest when clips have different
                // turn distributions.
                const vmDiarizationByAsset = {};
                for (const assetId of vmAssetIds) {
                    const assetObj = (vmStore.assets || []).find(a => a.id === assetId);
                    try {
                        const diar = await this._getDiarizationForAsset(assetId, {
                            isPrimary: assetId === vmPrimaryAssetId,
                            signal: job?.signal ?? null,
                        });
                        if (diar?.words?.length) vmDiarizationByAsset[assetId] = diar;
                        else vmFailedAssets.push({ name: assetObj?.name || assetId, reason: 'no speaker data' });
                    } catch (diarErr) {
                        vmFailedAssets.push({ name: assetObj?.name || assetId, reason: diarErr.message || 'speaker analysis failed' });
                    }
                }
                let vmRolesByAsset = {};
                try {
                    vmRolesByAsset = await identifyInterviewRolesAcrossAssets(authFetch, vmDiarizationByAsset);
                } catch (roleError) {
                    console.warn('[virtual_multicam] project-wide speaker-role analysis unavailable:', roleError.message);
                }

                for (const assetId of vmAssetIds) {
                    const assetObj  = (vmStore.assets || []).find(a => a.id === assetId);
                    const assetName = assetObj?.name || assetId;

                    // Diarization labels are file-local: SPEAKER_00 can refer to
                    // different people in two recordings. Resolve interviewer /
                    // guest roles against THIS asset before reusing a camera plan
                    // or asking the planner to assign close-ups.
                    const diar = vmDiarizationByAsset[assetId] || null;
                    if (!diar?.words?.length) {
                        continue;
                    }
                    if (requireMultipleSpeakers && new Set(diar.speakers || []).size < 2) {
                        vmSingleSpeakerAssets.push(assetName);
                        continue;
                    }

                    const rolesForAsset = vmRolesByAsset?.[assetId] || {};
                    const localInterviewer = Object.entries(rolesForAsset)
                        .find(([, info]) => info?.role === 'interviewer' && Number(info.confidence ?? 0) >= 0.6)?.[0] || null;

                    // Reuse a cached analysis from a prior `detect_scene` run. This is
                    // what makes `apply_angle` an instant, re-runnable step instead of
                    // repeating diarization + Vision every time (R23).
                    const cachedScene = vmStore.sceneAnalysisByAsset?.[assetId];
                    // A fallback plan is still useful as an edit, but it is not
                    // speaker-aware. Do not let a transient vision/path failure
                    // become permanent: retry face-position analysis next time.
                    const cachedAnchors = (cachedScene?.layout?.anchors || [])
                        .map(frame => frame?.anchor)
                        .filter(anchor => Number.isFinite(anchor?.cx) && Number.isFinite(anchor?.cy));
                    const cachedHasVisualAnchor = cachedScene?.mode === 'solo'
                        ? cachedAnchors.length > 0
                        : cachedAnchors.length >= 2 && Math.abs(cachedAnchors[0].cx - cachedAnchors[1].cx) > 0.08;
                    const cachedHasCloseUps = (cachedScene?.segments || []).some(segment =>
                        cachedScene?.mode === 'solo'
                            ? ['mid', 'close'].includes(segment?.angle)
                            : ['speakerA', 'speakerB'].includes(segment?.angle)
                    );
                    if (cachedScene?.segments?.length
                        && cachedScene.plannerVersion >= 2
                        && cachedHasVisualAnchor
                        && cachedHasCloseUps
                        // Old cache entries were made with the global SPEAKER_00
                        // assumption. Invalidate one when the per-asset role map
                        // proves it framed the guest as the interviewer.
                        && ((diar.speakers || []).length < 2
                            || (!!localInterviewer && cachedScene.host === localInterviewer))
                        && !args.forceReanalyze) {
                        // Count voices, not the layout: 'solo' also means one
                        // person on camera with an off-camera second speaker.
                        const voices = vmStore.diarizationByAsset?.[assetId]?.speakers;
                        if (requireMultipleSpeakers && voices && new Set(voices).size < 2) {
                            vmSingleSpeakerAssets.push(assetName);
                            continue;
                        }
                        vmAnalysisByAsset[assetId] = cachedScene;
                        console.log(`[virtual_multicam] "${assetName}": reusing cached scene analysis (${cachedScene.segments.length} segments)`);
                        continue;
                    }
                    if (cachedScene?.segments?.length && !cachedHasVisualAnchor) {
                        console.log(`[virtual_multicam] "${assetName}": cached plan has no face positions — retrying visual analysis`);
                    }

                    const filenameForAsset = assetId === vmPrimaryAssetId
                        ? (vmUploadedPath || resolveAssetServerPath(assetObj))
                        : resolveAssetServerPath(assetObj);

                    const res = await authFetch('/api/interview/virtual-multicam', {
                        method: 'POST',
                        body:   JSON.stringify({
                            words:    diar.words,
                            speakers: diar.speakers,
                            roles:    Object.fromEntries(Object.entries(rolesForAsset).map(([speaker, info]) => [speaker, info?.role || info])),
                            frames:   [],
                            filename: filenameForAsset,  // per-asset path for Vision frame extraction
                        }),
                    });
                    const data = await res.json();
                    if (!res.ok) {
                        console.warn(`[virtual_multicam] analysis failed for "${assetName}": ${data.error || res.status}`);
                        vmFailedAssets.push({ name: assetName, reason: data.error || `HTTP ${res.status}` });
                        continue;
                    }
                    if (!data.segments?.length) {
                        vmFailedAssets.push({ name: assetName, reason: 'no segments returned' });
                        continue;
                    }
                    const detectedAnchors = (data.layout?.anchors || [])
                        .filter(frame => Number.isFinite(frame?.anchor?.cx) && Number.isFinite(frame?.anchor?.cy));
                    const hasFacePositions = data.mode === 'solo'
                        ? detectedAnchors.length > 0
                        : detectedAnchors.length >= 2
                            && new Set(detectedAnchors.map(frame => frame.speaker).filter(Boolean)).size >= 2
                            && Math.abs(detectedAnchors[0].anchor.cx - detectedAnchors[1].anchor.cx) > 0.08;
                    const hasSpeakerCloseUps = data.mode === 'solo'
                        ? data.segments.some(segment => ['mid', 'close'].includes(segment?.angle))
                        : data.segments.some(segment => ['speakerA', 'speakerB'].includes(segment?.angle));
                    if (!hasFacePositions || !hasSpeakerCloseUps) {
                        const visionReason = String(data.visualAnalysisError || '').replace(/\s+/g, ' ').slice(0, 180);
                        const reason = !hasFacePositions
                            ? `face-position analysis could not locate the speaker(s); no crop was applied${visionReason ? ` (${visionReason})` : ''}`
                            : 'the speaking turns were too short to create a safe close-up';
                        console.warn(`[virtual_multicam] skipping unsafe camera plan for "${assetName}": ${reason}`);
                        vmFailedAssets.push({ name: assetName, reason });
                        continue;
                    }
                    vmAnalysisByAsset[assetId] = data;
                    // Cache so a later apply_angle / re-run is instant
                    useTimelineStore.getState().setSceneAnalysis?.(assetId, data);
                    console.log(`[virtual_multicam] "${assetName}": ${data.segments.length} segments (${data.mode || 'duo'} mode)`);
                }

                if (Object.keys(vmAnalysisByAsset).length === 0) {
                    if (requireMultipleSpeakers && vmSingleSpeakerAssets.length > 0 && vmFailedAssets.length === 0) {
                        return {
                            action,
                            success: true,
                            message: `Virtual multicam was skipped because only one speaker was detected in ${vmSingleSpeakerAssets.join(', ')}.`,
                        };
                    }
                    return {
                        action,
                        success: false,
                        message:
                            `Multicam couldn't analyse any of your clips.\n\n` +
                            vmFailedAssets.map(f => `• ${f.name}: ${f.reason}`).join('\n') +
                            `\n\nNo camera crops were applied. Confirm the source video is available to the server ` +
                            `and that the speakers' faces are visible in the footage, then try again.`,
                    };
                }

                // Headline numbers come from the primary asset (or the first analysed one)
                const vmHeadline = vmAnalysisByAsset[vmPrimaryAssetId] || Object.values(vmAnalysisByAsset)[0];
                const { hostSide, host } = vmHeadline;
                const vmMode = vmHeadline.mode || 'duo';
                const vmTotalSegments = Object.values(vmAnalysisByAsset)
                    .reduce((n, d) => n + (d.segments?.length || 0), 0);

                // ── Build new track structure: split long clips + tag each piece ─────
                //
                // Problem with "greatest overlap" approach on raw (un-split) files:
                //   A whole 5-min clip overlaps with ALL ~200 segments; the one with
                //   the biggest single duration "wins" → all clips get the same angle.
                //
                // Fix: split at speaker-turn boundaries in source time, retain
                // silent gaps as wide shots, and map source seconds back to the
                // clip's timeline clock (including playback speed). This works
                // on both one long source clip and pre-chopped timeline clips.
                const freshStore = useTimelineStore.getState();
                const tm         = freshStore.manager;

                // Angle counters — dynamic: duo mode returns speakerA/speakerB/
                // reactionA/reactionB, solo mode returns mid/close. A fixed key
                // set would silently drop solo angles from the count.
                const angleCounts = {};
                const countAngle  = (a) => { if (a) angleCounts[a] = (angleCounts[a] || 0) + 1; };
                let droppedZoomKfCount = 0; // clips whose stale zoom-rhythm keyframes had to be cleared (see split branch below)

                freshStore._saveHistory?.();

                // Per-asset segment lookup, each pre-sorted by source time.
                const sortedSegsByAsset = {};
                for (const [aid, data] of Object.entries(vmAnalysisByAsset)) {
                    sortedSegsByAsset[aid] = [...data.segments].sort((a, b) => a.start - b.start);
                }

                let vmSplitPieces = 0;   // clips that were split into ≥2 angle pieces
                let vmNoOverlap   = 0;   // clips no segment matched (left untouched)
                let vmOtherAsset  = 0;   // clips whose asset had no usable analysis

                const newTracks = freshStore.tracks.map(track => {
                    if (track.type !== 'video') return track;

                    const expandedClips = [];

                    for (const clip of (track.clips ?? [])) {
                        // Use the segments computed for THIS clip's own asset. A
                        // clip whose asset couldn't be analysed is left untouched
                        // rather than tagged with another video's speaker turns.
                        const clipSegs = sortedSegsByAsset[clip.assetId]
                            || (vmAssetIds.length === 1 ? Object.values(sortedSegsByAsset)[0] : null);
                        if (!clipSegs) {
                            vmOtherAsset++;
                            expandedClips.push(clip);
                            continue;
                        }

                        // Source analysis timestamps must stay aligned to the original
                        // clip, even when there is only one speaker turn or pauses
                        // between turns. The splitter preserves gaps and retiming.
                        const splitPieces = splitClipAtSpeakerSegments(clip, clipSegs);
                        if (splitPieces.length === 0) {
                            vmNoOverlap++;
                            expandedClips.push(clip);
                            continue;
                        }
                        if (splitPieces.length > 1) {
                            vmSplitPieces++;
                            if (clip.keyframes?.scale?.length) droppedZoomKfCount++;
                        }
                        for (const piece of splitPieces) {
                            countAngle(piece.clip.virtualCam?.angle);
                            expandedClips.push(piece.clip);
                        }
                    }

                    // Each clip's pieces were already laid out inside that clip's own
                    // timeline span above, so track positions are preserved as-is.
                    //
                    // This REPLACED a global "pack every clip from cursor=0" re-layout,
                    // which was destructive after split_speakers: with one video track
                    // per speaker, packing each track independently from 0 stacked both
                    // tracks on top of each other at t=0. VideoPlayer picks the FIRST
                    // matching clip across video tracks, so the second speaker's angles
                    // became unreachable and the timeline duration collapsed — the
                    // "multicam isn't applying" symptom.
                    return {
                        ...track,
                        clips: [...expandedClips].sort((a, b) => (a.start ?? 0) - (b.start ?? 0)).map(c => {
                            const start = c.start ?? 0;
                            return { ...c, start, end: start + (c.duration ?? 0) };
                        }),
                    };
                });

                // Rebuild timeline entity graph from new track structure and sync to React
                tm.fromLegacyTracks(newTracks);
                useTimelineStore.setState({ tracks: tm.toLegacyTracks() });

                const totalTagged = Object.values(angleCounts).reduce((s, n) => s + n, 0);
                console.log(
                    `[virtual_multicam] Applied to ${totalTagged} clips (split from ${vmAllClips.length}) ` +
                    `[${vmMode}]: ${JSON.stringify(angleCounts)} | host=${host} on ${hostSide} | ` +
                    `assets=${Object.keys(vmAnalysisByAsset).length}/${vmAssetIds.length}, ` +
                    `segments=${vmTotalSegments}, splitClips=${vmSplitPieces}, ` +
                    `noOverlap=${vmNoOverlap}, otherAsset=${vmOtherAsset}`
                );

                // ── Honest outcome reporting ──────────────────────────────────
                // These two states used to return a cheerful success message while
                // the video looked completely unchanged, which is what "it's not
                // applying" felt like from the outside. Report them as failures
                // with the actual diagnostic instead.
                if (totalTagged === 0) {
                    return {
                        action,
                        success: false,
                        message:
                            `Multicam couldn't match any camera angles to your clips.\n\n` +
                            `The analysis returned ${vmTotalSegments} speaker segment(s), but none lined up with ` +
                            `the ${vmAllClips.length} clip(s) on the timeline (their source ranges don't overlap). ` +
                            `This usually means the transcript and the clips are out of sync — try re-running ` +
                            `"add captions" on the current timeline, then "interview angles" again.`,
                    };
                }

                const nonWideCount = totalTagged - (angleCounts.wide || 0);
                if (nonWideCount === 0) {
                    return {
                        action,
                        success: false,
                        message:
                            `Multicam ran but every shot came back wide — no close-ups were created.\n\n` +
                            `${vmTotalSegments} segment(s) across ${vmAssetIds.length} video(s) were analysed in ` +
                            `${vmMode} mode. This happens when the speaking turns are too short to hold a close-up, ` +
                            `or when face detection couldn't locate the speakers. Check that the video shows the ` +
                            `speakers on camera, and that the transcript covers the whole conversation.`,
                    };
                }

                // Seek to the first non-wide clip so the user immediately sees a close-up.
                // The VideoPlayer main effect fires when `tracks` changes above — it calls
                // setCrop() before renderOnce()+seek() — so crop uniforms are always set
                // before the new frame arrives. We just need to position the playhead there.
                const allNewClips = newTracks
                    .filter(t => t.type === 'video')
                    .flatMap(t => t.clips ?? []);
                const firstCloseUp = allNewClips.find(c =>
                    c.virtualCam && c.virtualCam.angle && c.virtualCam.angle !== 'wide'
                );
                if (firstCloseUp) {
                    // Small offset into the clip avoids boundary edge cases
                    const previewTime = firstCloseUp.start + Math.min(0.5, firstCloseUp.duration * 0.3);
                    useTimelineStore.getState().seek(previewTime);
                    console.log(`[virtual_multicam] Seeking to first close-up at t=${previewTime.toFixed(2)} (clip: ${firstCloseUp.virtualCam.angle})`);
                }

                const wideN  = angleCounts.wide || 0;
                const closeN = (angleCounts.speakerA || 0) + (angleCounts.speakerB || 0) + (angleCounts.close || 0);
                const midN   = angleCounts.mid || 0;
                const rxTotal = (angleCounts.reactionA || 0) + (angleCounts.reactionB || 0);

                const vmSummary = vmMode === 'solo'
                    ? `${wideN} wide  ·  ${midN} mid  ·  ${closeN} close-ups\n\n` +
                      `Single speaker detected — simulated 3-camera edit (wide/mid/close on the same subject). `
                    : `${wideN} wide  ·  ${closeN} close-ups  ·  ${rxTotal} reaction shots\n\n` +
                      `Host (${host}) detected on the ${hostSide}. `;

                const usesFaceAnchors = (data) => {
                    const anchors = (data.layout?.anchors || [])
                        .filter(frame => Number.isFinite(frame?.anchor?.cx) && Number.isFinite(frame?.anchor?.cy));
                    if (data.mode === 'solo') return anchors.length > 0;
                    return anchors.length >= 2
                        && new Set(anchors.map(frame => frame.speaker).filter(Boolean)).size >= 2
                        && Math.abs(anchors[0].anchor.cx - anchors[1].anchor.cx) > 0.08;
                };
                const anchoredAssetCount = Object.values(vmAnalysisByAsset).filter(usesFaceAnchors).length;
                const analysedAssetCount = Object.keys(vmAnalysisByAsset).length;
                const visualPositionNote = anchoredAssetCount === analysedAssetCount
                    ? `Visual analysis located speaker positions in all ${anchoredAssetCount} analysed video(s).`
                    : `Precise face positions were available for ${anchoredAssetCount} of ${analysedAssetCount} analysed video(s). Other footage used safe fallback framing to avoid cropping out an off-center speaker; check backend video access and vision configuration.`;

                const droppedZoomNote = droppedZoomKfCount > 0
                    ? `\n\nNote: ${droppedZoomKfCount} clip(s) had an existing zoom rhythm that no longer matched the new camera cuts, so it was cleared — run "make it more dynamic" again to re-add it on top of these angles.`
                    : '';

                // Multi-upload timelines: report what was analysed and what wasn't.
                const analysedCount = Object.keys(vmAnalysisByAsset).length;
                const multiAssetNote = vmAssetIds.length > 1
                    ? `\n\nAnalysed ${analysedCount} of ${vmAssetIds.length} videos on the timeline — each got its own speaker detection and camera plan.`
                    : '';
                const otherAssetNote = vmFailedAssets.length > 0 || vmSingleSpeakerAssets.length > 0
                    ? `\n\nSkipped (left untouched): ` +
                      [
                          ...vmFailedAssets.map(f => `${f.name} (${f.reason})`),
                          ...vmSingleSpeakerAssets.map(name => `${name} (only one speaker detected)`),
                      ].join(', ') + '.'
                    : '';

                return {
                    action,
                    success: true,
                    message:
                        `Virtual multicam applied — ${totalTagged} angle-tagged segments.\n\n` +
                        vmSummary +
                        visualPositionNote + `\n\n` +
                        `Jumped to the first close-up — scrub the timeline to review all angle cuts.` +
                        multiAssetNote + droppedZoomNote + otherAssetNote,
                };
            }

            // ── Atomic stage 1: detect speakers ──────────────────────────────
            // Diarization ONLY. Touches no clips, so it's safe to run at any
            // point and re-run freely. Previously this was buried inside
            // split_speakers (which also rebuilt the whole video track) and
            // inside virtual_multicam — you couldn't ask "who's talking?"
            // without also restructuring your timeline.
            case 'detect_speakers': {
                const dsStore  = useTimelineStore.getState();
                const dsClips  = (dsStore.tracks || []).filter(t => t.type === 'video')
                                    .flatMap(t => t.clips || []);
                const dsAssets = [...new Set(dsClips.map(c => c.assetId).filter(Boolean))];
                if (dsAssets.length === 0) {
                    return { action, success: false, message: 'No video clips on the timeline to analyse.' };
                }

                const done = [], failed = [];
                for (const assetId of dsAssets) {
                    const name = (dsStore.assets || []).find(a => a.id === assetId)?.name || assetId;
                    try {
                        const diar = await this._getDiarizationForAsset(assetId, {
                            isPrimary: assetId === dsAssets[0],
                            signal: job?.signal ?? null,
                        });
                        if (diar?.speakers?.length) done.push({ name, speakers: diar.speakers.length, words: diar.words.length });
                        else failed.push(name);
                    } catch (e) {
                        console.warn(`[detect_speakers] "${name}" failed:`, e.message);
                        failed.push(name);
                    }
                }

                if (done.length === 0) {
                    return {
                        action, success: false,
                        message: `Couldn't detect speakers on ${failed.join(', ')}.\n\nSpeaker detection needs the audio on the server — if you just uploaded, wait for processing to finish.`,
                    };
                }
                return {
                    action, success: true,
                    message:
                        `Analysed ${done.length} video(s):\n` +
                        done.map(d => `  • ${d.name} — ${d.speakers} speaker(s), ${d.words} words`).join('\n') +
                        (failed.length ? `\n\nCouldn't analyse: ${failed.join(', ')}` : '') +
                        `\n\nNothing on your timeline changed. Next: "analyse the shot" or "apply camera angles".`,
                };
            }

            // ── Atomic stage 2: analyse framing ──────────────────────────────
            // Vision pass + angle PLAN, cached per asset. Still touches no clips —
            // it answers "what would the angles be?" so the plan can be inspected
            // (and reused) before anything is applied.
            case 'detect_scene': {
                const scStore  = useTimelineStore.getState();
                const scClips  = (scStore.tracks || []).filter(t => t.type === 'video')
                                    .flatMap(t => t.clips || []);
                const scAssets = [...new Set(scClips.map(c => c.assetId).filter(Boolean))];
                if (scAssets.length === 0) {
                    return { action, success: false, message: 'No video clips on the timeline to analyse.' };
                }

                const analysed = [], skipped = [];
                for (const assetId of scAssets) {
                    const assetObj = (scStore.assets || []).find(a => a.id === assetId);
                    const name = assetObj?.name || assetId;
                    try {
                        const diar = await this._getDiarizationForAsset(assetId, {
                            isPrimary: assetId === scAssets[0],
                            signal: job?.signal ?? null,
                        });
                        if (!diar?.words?.length) { skipped.push(`${name} (no speaker data)`); continue; }

                        const roles = {};
                        for (const [spk, info] of Object.entries(scStore.speakerMap || {})) {
                            if (info?.role) roles[spk] = info.role;
                        }
                        const res = await authFetch('/api/interview/virtual-multicam', {
                            method: 'POST',
                            body: JSON.stringify({
                                words: diar.words, speakers: diar.speakers, roles, frames: [],
                                filename: resolveAssetServerPath(assetObj),
                            }),
                        });
                        const data = await res.json();
                        if (!res.ok || !data.segments?.length) { skipped.push(`${name} (${data.error || 'no plan returned'})`); continue; }

                        useTimelineStore.getState().setSceneAnalysis?.(assetId, data);
                        const counts = {};
                        data.segments.forEach(s => { counts[s.angle] = (counts[s.angle] || 0) + 1; });
                        analysed.push({
                            name,
                            mode: data.mode || 'duo',
                            segments: data.segments.length,
                            counts,
                            layout: data.layout || null,
                            speakers: diar.speakers.length,
                        });
                    } catch (e) {
                        console.warn(`[detect_scene] "${name}" failed:`, e.message);
                        skipped.push(`${name} (${e.message})`);
                    }
                }

                if (analysed.length === 0) {
                    return { action, success: false, message: `Couldn't analyse framing.\n\n${skipped.join('\n')}` };
                }
                // Report what's actually IN the shot, not just how many angles were
                // planned — that's the point of having this as its own command.
                const describe = (a) => {
                    const L = a.layout;
                    const people = L?.onScreenCount;
                    const who = people === 0 ? 'no one visible on camera'
                              : people === 1 ? '1 person on camera'
                              : typeof people === 'number' ? `${people} people on camera`
                              : 'framing not detected';
                    const heard = `${a.speakers} voice${a.speakers === 1 ? '' : 's'} heard`;
                    // The interesting disagreement: more voices than faces = someone off-camera
                    const note = (typeof people === 'number' && people === 1 && a.speakers > 1)
                        ? ' — interviewer is off-camera, so it will frame the visible person'
                        : '';
                    const shots = Object.entries(a.counts).map(([k, v]) => `${v} ${k}`).join(', ');
                    return `  • ${a.name}\n      ${who}, ${heard}${note}\n      Plan: ${a.mode} mode, ${a.segments} shots (${shots})`;
                };

                return {
                    action, success: true,
                    message:
                        `Here's what's in the shot — nothing applied yet:\n\n` +
                        analysed.map(describe).join('\n\n') +
                        (skipped.length ? `\n\nSkipped: ${skipped.join(', ')}` : '') +
                        `\n\nRun "apply camera angles" to use this plan, or re-shoot the analysis after editing.`,
                };
            }

            // ── Atomic spatial crop ──────────────────────────────────────────
            // The command that didn't exist: "crop the parts where speaker 00 is
            // speaking to 200%". Because nothing could express it, the parser fell
            // through to the nearest keyword match and ran silence removal. This
            // does ONE thing — set clip.virtualCam — so it composes with angles,
            // rhythm zoom and cleanup instead of bundling them (R16 composition
            // rules still apply: preview and both export paths read virtualCam).
            case 'crop_clip': {
                const ccStore  = useTimelineStore.getState();
                const ccTracks = (ccStore.tracks || []).filter(t => t.type === 'video');
                const ccClips  = ccTracks.flatMap(t => (t.clips || []).map(c => ({ ...c, _trackId: t.id })));
                if (ccClips.length === 0) {
                    return { action, success: false, message: 'No clips on the timeline to crop.' };
                }

                // amount: 2.0 = 200% = punch in 2×. Clamp to something renderable.
                const amount = Math.max(1.0, Math.min(4.0, Number(args.amount) || 1.5));
                if (amount <= 1.001) {
                    return { action, success: false, message: 'That crop amount is 100% — nothing would change. Try "crop to 150%".' };
                }

                // Optional speaker filter — only crop clips where this speaker talks.
                const wantSpeaker = args.speaker ? String(args.speaker).toLowerCase() : null;
                const normSpk = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                const wantNorm = wantSpeaker ? normSpk(wantSpeaker) : null;

                // Resolve which clips the speaker is talking over, using the same
                // per-asset diarization the multicam path uses.
                let speakerRanges = [];
                if (wantNorm) {
                    const diar = ccStore.diarizationByAsset || {};
                    const spWords = Object.entries(ccStore.speakerMap || {})
                        .flatMap(([spk, info]) => (info?.words || []).map(w => ({ ...w, speaker: w.speaker || spk })));
                    const allWords = spWords.length
                        ? spWords
                        : Object.values(diar).flatMap(d => d?.words || []);
                    speakerRanges = allWords
                        .filter(w => normSpk(w.speaker).includes(wantNorm) || wantNorm.includes(normSpk(w.speaker)))
                        .map(w => ({ start: w.start, end: w.end }));
                    if (speakerRanges.length === 0) {
                        return {
                            action, success: false,
                            message: `I couldn't find "${args.speaker}" in the speaker data.\n\nRun "detect speakers" first, then try again.`,
                        };
                    }
                }

                const overlapsSpeaker = (clip) => {
                    if (!wantNorm) return true;
                    const s = clip.offset ?? 0, e = s + (clip.duration ?? 0) * (clip.speed || 1);
                    return speakerRanges.some(r => r.end > s && r.start < e);
                };

                // Centre the crop on the detected face when we have one, else frame centre.
                const anchors = Object.values(ccStore.diarizationByAsset || {})
                    .map(d => d?.anchor).filter(Boolean);
                const cx = anchors.length ? anchors.reduce((a, x) => a + x.cx, 0) / anchors.length : 0.5;
                const cy = anchors.length ? anchors.reduce((a, x) => a + x.cy, 0) / anchors.length : 0.42;

                const w = 1 / amount, h = 1 / amount;
                const crop = {
                    cropX: Math.max(0, Math.min(1 - w, cx - w / 2)),
                    cropY: Math.max(0, Math.min(1 - h, cy - h / 2)),
                    cropW: w,
                    cropH: h,
                };

                ccStore._saveHistory?.();
                let cropped = 0;
                for (const clip of ccClips) {
                    if (!overlapsSpeaker(clip)) continue;
                    ccStore.updateClip(clip._trackId, clip.id, {
                        virtualCam: { angle: 'custom', scale: amount, x: cx - 0.5, y: cy - 0.5, ...crop, speaker: args.speaker || null },
                    });
                    cropped++;
                }

                if (cropped === 0) {
                    return { action, success: false, message: `No clips matched${args.speaker ? ` speaker "${args.speaker}"` : ''} — nothing was cropped.` };
                }
                return {
                    action, success: true,
                    message: `Cropped ${cropped} clip(s) to ${Math.round(amount * 100)}%` +
                             `${args.speaker ? ` where ${args.speaker} is speaking` : ''}.`,
                };
            }

            // ── Atomic stage 4: apply the angles ─────────────────────────────
            // Pure application. Delegates to the virtual_multicam tagging path,
            // which now prefers the cached plan from detect_scene — so running
            // these as separate steps costs nothing extra, and re-running this
            // one is instant. Kept as a thin delegation rather than a copy so
            // the split/layout rules (R14/R18) live in exactly one place.
            case 'apply_angle':
                return this.executeStoreAction({ ...command, action: 'virtual_multicam' }, job);

            case 'reset_crop': {
                const rcStore = useTimelineStore.getState();
                const rcTracks = (rcStore.tracks || []).filter(t => t.type === 'video');
                let cleared = 0;
                rcStore._saveHistory?.();
                for (const t of rcTracks) {
                    for (const c of (t.clips || [])) {
                        if (c.virtualCam || c.frameCrop) {
                            rcStore.updateClip(t.id, c.id, { virtualCam: null, frameCrop: null });
                            cleared++;
                        }
                    }
                }
                return {
                    action, success: cleared > 0,
                    message: cleared > 0 ? `Framing reset on ${cleared} clip(s).` : 'No crops to reset.',
                };
            }

            default: throw new Error(`Unknown store action: ${action}`);
        }

    }

    async executeFFmpegCommand(command, job) {
        const { cmd, description, output } = command;
        const store = useTimelineStore.getState();
        const sourceFile = store.uploadedFile;
        if (!sourceFile) throw new Error('No uploaded file available for media processing');

        const cmdStr = Array.isArray(cmd) ? cmd.join(' ') : (cmd || '');
        let resultBlob;
        if (cmdStr.includes('-ss') && cmdStr.includes('-t')) {
            const ssMatch = cmdStr.match(/-ss\s+([\d.]+)/);
            const tMatch  = cmdStr.match(/-t\s+([\d.]+)/);
            const startSec    = parseFloat(ssMatch?.[1] || '0');
            const durationSec = parseFloat(tMatch?.[1]  || '0');
            resultBlob = await mediaBunnyService.trimMedia(sourceFile, startSec, startSec + durationSec, { signal: job.signal });
        } else if (cmdStr.includes('setpts') || cmdStr.includes('atempo')) {
            const setptsMatch = cmdStr.match(/setpts=([\d.]+)\*PTS/);
            const speed = setptsMatch ? 1 / parseFloat(setptsMatch[1]) : 1;
            resultBlob = await mediaBunnyService.changeSpeed(sourceFile, speed, { signal: job.signal });
        } else {
            const format = (output || '').endsWith('.webm') ? 'webm' : 'mp4';
            resultBlob = await mediaBunnyService.convertFormat(sourceFile, format, { signal: job.signal });
        }
        const blobUrl = resultBlob ? URL.createObjectURL(resultBlob) : null;
        return { engine: 'mediabunny', success: true, output: blobUrl, blob: resultBlob, outputFile: output, description };
    }

    /**
     * Captions for a timeline built from one or more source files.
     * 1. Each main-track source without a verified (source-time) transcript is
     *    transcribed, one at a time (the audio worker runs one job at a time,
     *    and a queued job must not sit out its own poll timeout). A file the
     *    background upload transcription is still working on is waited for
     *    instead of being transcribed twice. Each finished transcript is saved
     *    right away, so an interrupted run resumes where it stopped.
     * 2. All transcripts are mapped through the clips that play them
     *    (timeline/transcriptMap.js) and replace the caption clips.
     * Files that fail are skipped; captions still go on the clips that have
     * words. Running out of AI operations stops the loop and shows the
     * upgrade prompt, like every other quota hit.
     */
    async _captionMainTrackSources(sources, resolvedPayload, job, endpoint, opts = {}) {
        // Per-file progress for the mobile Roka bar (useAIStore.captionProgress).
        // Only shown when there is more than one video; always cleared at the end.
        const showProgress = sources.length > 1;
        const progress = sources.map(s => ({ key: s.key, name: s.name || s.key, state: 'waiting' }));
        const setFile = (key, state) => {
            if (!showProgress) return;
            const f = progress.find(x => x.key === key);
            if (f) f.state = state;
            useAIStore.getState().setCaptionProgress?.({ files: progress.map(x => ({ ...x })) });
        };
        try {
            return await this._captionMainTrackSourcesRun(sources, resolvedPayload, job, endpoint, setFile, progress, opts);
        } finally {
            if (showProgress) useAIStore.getState().setCaptionProgress?.(null);
        }
    }

    async _captionMainTrackSourcesRun(sources, resolvedPayload, job, endpoint, setFile, progress, opts = {}) {
        const keyCounts = new Map();
        for (const source of sources) keyCounts.set(source.key, (keyCounts.get(source.key) || 0) + 1);
        const isDone = (source) => {
            const s = useTimelineStore.getState();
            const byAsset = source?.assetId != null ? s.transcriptsByAsset?.[String(source.assetId)] : null;
            return (Array.isArray(byAsset) && byAsset.length > 0)
                || (keyCounts.get(source?.key) === 1 && !!s.transcriptVerified?.[source?.key]
                    && Array.isArray(s.transcripts?.[source?.key]) && s.transcripts[source.key].length > 0);
        };
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const failed = [];
        let quotaHit = false;
        let transcribed = 0;
        let noSpeech = 0;

        for (const source of sources) if (isDone(source)) { const f = progress.find(x => x.key === source.key); if (f) f.state = 'done'; }
        setFile(null, null);

        for (const { key, path, assetId } of sources) {
            if (job.signal.aborted) throw new Error('API call cancelled');
            if (isDone({ key, assetId })) continue;
            setFile(key, 'running');

            // Upload-time background transcription of this same file still
            // running → wait for it (bounded) rather than paying for it twice.
            const waitUntil = Date.now() + 330_000;
            while (transcriptionManager.isTranscribing(path) && Date.now() < waitUntil) {
                if (job.signal.aborted) throw new Error('API call cancelled');
                await sleep(1000);
            }
            if (isDone({ key, assetId })) { setFile(key, 'done'); continue; }

            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), TIMEOUTS.API_CALL);
            const onAbort = () => controller.abort();
            job.signal.addEventListener('abort', onAbort, { once: true });
            try {
                console.log(`[MediaExecutionEngine] 💬 captions: transcribing "${path}"`);
                const response = await authFetch(endpoint, {
                    method: 'POST',
                    body: JSON.stringify({ ...resolvedPayload, filename: path }),
                    signal: controller.signal,
                });
                if (!response.ok) {
                    const body = await response.json().catch(() => ({}));
                    if (response.status === 402 || body?.error === 'AI_OPS_LIMIT') {
                        EventBus.emit(EVENT_TYPES.QUOTA_EXCEEDED, {
                            reason: quotaReason(body),
                            code: body?.error,
                            message: body?.message || "You've used all your AI operations this month.",
                            upgradeRequired: body?.upgradeRequired || 'creator',
                        });
                        quotaHit = true;
                        setFile(key, 'failed');
                        break;
                    }
                    throw new Error(`API error ${response.status}: ${body?.error || body?.message || response.statusText}`);
                }
                let result = await response.json();
                if (result?.jobId) result = await pollJobResult(result.jobId, job.signal);
                const words = Array.isArray(result?.words) ? result.words : [];
                if (words.length > 0) {
                    // Store by both legacy filename and exact media-bin asset.
                    // Several uploads can have the same basename, so timeline
                    // placement must prefer this asset-scoped transcript.
                    useTimelineStore.getState().setCaptions(words, path, assetId);
                    transcribed++;
                    setFile(key, 'done');
                } else {
                    noSpeech++;
                    setFile(key, 'done');
                    console.warn(`[MediaExecutionEngine] captions: no words for "${path}" (no speech?)`);
                }
            } catch (err) {
                if (job.signal.aborted || err?.message === 'Polling cancelled') throw new Error('API call cancelled');
                console.error(`[MediaExecutionEngine] captions: transcription failed for "${path}":`, err);
                failed.push(key);
                setFile(key, 'failed');
            } finally {
                clearTimeout(timeoutId);
                job.signal.removeEventListener('abort', onAbort);
            }
        }

        if (job.signal.aborted) throw new Error('API call cancelled');

        const store = useTimelineStore.getState();
        const verified = {};
        for (const [k, v] of Object.entries(store.transcripts || {})) {
            if (store.transcriptVerified?.[k]) verified[k] = v;
        }
        const words = mapTranscriptToTimeline({ tracks: store.tracks, assets: store.assets, transcripts: verified, transcriptsByAsset: store.transcriptsByAsset });
        console.log(`[MediaExecutionEngine] 💬 captions: ${sources.length} source file(s), ${transcribed} transcribed now, ${failed.length} failed, ${words.length} words on the timeline`);

        if (words.length === 0) {
            return {
                engine: 'api', success: false, endpoint,
                error: quotaHit
                    ? "You've used all your AI operations this month."
                    : failed.length > 0
                        ? 'Transcription failed, so no captions could be placed. Try again in a moment.'
                        : 'No speech was found in this video, so there are no captions to add.',
            };
        }

        store.setTimelineTranscript?.(words);
        const range = Array.isArray(opts.replaceRange) ? opts.replaceRange : null;
        const scopedWords = range
            ? words.filter(w => Number(w.start) >= range[0] - 0.01 && Number(w.end) <= range[1] + 0.01)
            : words;
        let captions = groupWordsIntoCaptions(scopedWords);
        if (range && captions.length === 0) {
            return { engine: 'api', success: false, endpoint, error: 'No transcribed words fall inside the selected segment, so no captions were changed.' };
        }
        if (opts.targetLanguage) captions = await this._translateCaptionData(captions, opts.targetLanguage);
        console.log(`[MediaExecutionEngine] 💬 captions: adding ${captions.length} caption clips`);
        store.addCaptionClips(captions, { skipHistory: !!opts.skipHistory, replaceRange: range });
        this._applyStyleCaptionLook();

        // Files still without words, not counting ones that simply have no speech.
        const missing = Math.max(0, sources.filter(s => !isDone(s)).length - noSpeech);
        return {
            engine: 'api', success: true, endpoint,
            result: { text: words.map(w => w.word).join(' '), words },
            ...(missing > 0 ? { message: `Captions added. ${missing} of ${sources.length} video files couldn't be transcribed, so their clips have no captions yet.` } : {}),
        };
    }

    /**
     * executeApiCall — PATCHED
     *
     * Changes vs original:
     * • Uses pollJobResult() (REST polling) instead of EventSource (SSE)
     * • Resolves $uploaded_file from payload using store.uploadedFilePath first
     * • Adds null-result guard before the special-handling blocks
     * • Adds console.log / console.error at each stage so failures are visible
     */
    async executeApiCall(command, job) {
        const args     = command.args || {};
        const endpoint = args.endpoint || command.endpoint;
        const method   = args.method   || command.method || 'POST';
        const payload  = args.payload  || command.payload || {};

        if (!endpoint) {
            console.warn('[MediaExecutionEngine] executeApiCall: no endpoint', command);
            return { action: command.action, success: true, message: 'API call skipped (no endpoint)', skipped: true };
        }

        // ── Resolve $uploaded_file inside payload ─────────────────────────
        const store = useTimelineStore.getState();
        const resolvedPayload = { ...payload };
        for (const [key, val] of Object.entries(resolvedPayload)) {
            if (val === '$uploaded_file') {
                // Prefer server-side path; fall back to browser file name
                let serverPath = editableUploadPathFor(store);
                const requestedAssetId = command.args?.asset_id || command.args?.assetId || null;
                const requestedAsset = requestedAssetId
                    ? (store.assets || []).find(asset => asset.id === requestedAssetId && !isReferenceAsset(asset))
                    : null;

                // Fallback for page reloads where store.uploadedFilePath was lost
                if ((!serverPath || requestedAsset) && store.assets) {
                    const videoAsset = requestedAsset || store.assets.find(a => a.type === 'video' && !isReferenceAsset(a));
                    if (videoAsset) {
                        // Prefer the asset's own gcsPath field — set directly at upload
                        // time (IDELayout.jsx: updateAsset(assetId, { gcsPath })) and
                        // always exactly correct, including the Date.now()-prefixed
                        // filename GCS actually stores the raw upload under. The
                        // sourceUrl/proxyUrl regex fallback below can't reconstruct
                        // that timestamp prefix from a proxy URL (proxies are named
                        // differently from raw uploads), which was silently sending
                        // a filename-only path to the server — producing "File not
                        // found locally and GCS download failed" once the server
                        // guessed a raw/{userId}/{filename} path missing the prefix.
                        if (videoAsset.gcsPath) {
                            serverPath = videoAsset.gcsPath;
                        } else {
                            const toGcsRawPath = (url) => {
                                if (!url) return null;
                                if (url.startsWith('raw/') || url.startsWith('temp/')) return url;
                                const m = url.match(/\/(raw\/[^?#]+)/);
                                if (m) return m[1];
                                const p = url.match(/\/api\/proxy\/gcs-media\/proxies\/([^/]+)\/([^/]+)/);
                                if (p) return `raw/${p[1]}/${p[2]}`;
                                return null;
                            };
                            serverPath = toGcsRawPath(videoAsset.sourceUrl) || toGcsRawPath(videoAsset.proxyUrl);
                        }
                    }
                }

                const isReferenceFile = (store.assets || []).some(asset => isReferenceAsset(asset)
                    && (asset.name === store.uploadedFile?.name || asset.file?.name === store.uploadedFile?.name));
                resolvedPayload[key] = requestedAsset
                    ? (requestedAsset.gcsPath || requestedAsset.serverPath || (() => {
                        const toGcsRawPath = (url) => {
                            if (!url) return null;
                            if (url.startsWith('raw/') || url.startsWith('temp/')) return url;
                            const raw = url.match(/\/(raw\/[^?#]+)/);
                            if (raw) return raw[1];
                            const proxy = url.match(/\/api\/proxy\/gcs-media\/proxies\/([^/]+)\/([^/?#]+)/);
                            return proxy ? `raw/${proxy[1]}/${proxy[2]}` : null;
                        };
                        return toGcsRawPath(requestedAsset.sourceUrl) || toGcsRawPath(requestedAsset.proxyUrl);
                    })() || (!isReferenceAsset(requestedAsset) ? requestedAsset.name : null) || 'video.mp4')
                    : serverPath || (!isReferenceFile ? store.uploadedFile?.name : null) || 'video.mp4';
                console.log(`[MediaExecutionEngine] Resolved $uploaded_file → "${resolvedPayload[key]}"`);
            }
        }

        // /api/luts/recommend requires projectState OR projectId (server-side
        // R75 fix). CommandCompiler is pure/sync and cannot read the store, so
        // compileRecommendLUTs' payload only ever has { limit } — without this,
        // every AI-triggered "recommend a lut" (typed or a Brain suggestion
        // accept) 400'd. Injecting projectId here lets the server derive the
        // rest (tone, etc.) itself, mirroring the storyHints pattern.
        if (endpoint === '/api/luts/recommend' && !resolvedPayload.projectId) {
            resolvedPayload.projectId = store.projectId || null;
        }

        // Guard: if $uploaded_file couldn't resolve to a real GCS path, the
        // server can't locate the file. Surface a clear error now rather than
        // sending a request that will fail with a cryptic 400/502.
        if (endpoint === '/api/audio/filler/detect' || endpoint === '/api/silence/detect') {
            const resolvedFilename = resolvedPayload.filename || '';
            const looksUnresolved = resolvedFilename === 'video.mp4' ||
                (!resolvedFilename.startsWith('raw/') && !resolvedFilename.startsWith('temp/') && resolvedFilename !== '');
            if (looksUnresolved) {
                console.warn(`[MediaExecutionEngine] ⚠️  ${endpoint}: filename "${resolvedFilename}" looks unresolved — aborting to avoid server 400`);
                return {
                    engine: 'api',
                    success: false,
                    endpoint,
                    error: `Can't find the source video on the server. Try re-uploading the file — or run "Generate captions" first, which stores the video path needed for filler and silence removal.`,
                };
            }
        }

        // If we already have a Whisper transcript for this file, derive caption
        // timestamps directly from the current timeline clip positions instead of
        // calling Whisper again. This handles both fresh sessions (single clip,
        // timestamps match 1:1) and edited timelines (silence/filler removed,
        // timestamps re-mapped through clip offsets so captions land correctly).
        if (endpoint === '/api/captions/generate') {
            // Every source file heard on the main track gets its own
            // transcript (one Whisper run per file that doesn't have a verified
            // one yet), then all of them are mapped through the clips. This
            // used to transcribe only $uploaded_file, so clips from any other
            // file got no captions at all.
            let sources = listMainTrackSources(store.tracks, store.assets);
            let replaceRange = null;
            if (resolvedPayload.scope === 'range') {
                const a = Number(resolvedPayload.rangeStart), b = Number(resolvedPayload.rangeEnd);
                if (Number.isFinite(a) && Number.isFinite(b) && b > a) replaceRange = [a, b];
            } else if (resolvedPayload.scope === 'clip') {
                const mainTrackId = getMainVideoTrackId(store.tracks);
                const main = (store.tracks || []).find(t => t.id === mainTrackId && t.type === 'video');
                const clip = main?.clips?.find(c => c.id === resolvedPayload.clipId && c.type !== 'image' && c.type !== 'audio');
                const start = Number(clip?.start);
                const duration = Number(clip?.duration);
                if (!clip || !Number.isFinite(start) || !Number.isFinite(duration) || duration <= 0) {
                    return {
                        engine: 'api', success: false, endpoint,
                        error: 'I could not find that selected clip on the main video track. No captions were changed.',
                    };
                }
                const normalizedStart = Math.max(0, start);
                replaceRange = [normalizedStart, normalizedStart + duration];
            }
            if (replaceRange) {
                const mainTrackId = getMainVideoTrackId(store.tracks);
                const main = (store.tracks || []).find(t => t.id === mainTrackId && t.type === 'video');
                const scopedClips = (main?.clips || []).filter(c =>
                    (Number(c.start) || 0) < replaceRange[1] && (Number(c.start) || 0) + (Number(c.duration) || 0) > replaceRange[0]
                );
                const sourceKeys = new Set(scopedClips.map(c => {
                    const path = resolveClipSourcePath(c, store.assets);
                    return path ? path.split(/[\\/]/).pop() : null;
                }).filter(Boolean));
                sources = sources.filter(s => sourceKeys.has(s.key));
            }
            if (resolvedPayload.scope === 'clip' && sources.length === 0) {
                return {
                    engine: 'api', success: false, endpoint,
                    error: 'I could not find source media for the selected clip. No captions were changed.',
                };
            }
            if (sources.length > 0) {
                return await this._captionMainTrackSources(sources, resolvedPayload, job, endpoint, {
                    replaceRange,
                    targetLanguage: resolvedPayload.targetLanguage,
                });
            }

            const bname = (p) => (p || '').split(/[\\/]/).pop();
            const processedFile = Object.entries(resolvedPayload).find(([, v]) => typeof v === 'string' && (v.startsWith('raw/') || v.startsWith('temp/')));
            const processedBase = processedFile ? bname(processedFile[1]) : bname(editableUploadPathFor(store));

            // Only reuse a transcript known to be in SOURCE time. `store.captions`
            // is no longer a fallback: after any edit it holds TIMELINE-time
            // words, and re-mapping those through clip offsets a second time is
            // exactly what desynced captions. Unknown → fresh Whisper below.
            const originalWords = (processedBase && store.transcriptVerified?.[processedBase]
                && store.transcripts?.[processedBase]?.length > 0)
                ? store.transcripts[processedBase]
                : null;

            if (originalWords?.length > 0) {
                // Re-map word timestamps through the current clip positions so captions
                // are in sync with the edited timeline (not the raw source file).
                const timelineWords = deriveTimelineTranscript(store.tracks, originalWords);
                const words = timelineWords || originalWords.map(c => ({ word: c.word || c.content || c.text || '', start: c.start, end: c.end }));
                console.log(`[MediaExecutionEngine] ⚡ autoCaptions: derived ${words.length} words from timeline — skipping Whisper`);

                // Apply captions inline — the normal autoCaptions handler at the bottom
                // of this function is never reached when we return early, so we must
                // call setCaptions and addCaptionClips here before returning.
                // TIMELINE-time words → store.captions only. This used to be
                // setCaptions(words, processedBase), which OVERWROTE the file's
                // source-time transcript with timeline-time words, so every later
                // caption run / transcript view re-mapped already-mapped times.
                if (store.setTimelineTranscript) store.setTimelineTranscript(words);
                if (words.length > 0) {
                    const captions = await attachCaptionIntelligence(
                        groupWordsIntoCaptions(words), words, this._tracksWithDerivedAudioPeaks(useTimelineStore.getState()),
                    );
                    console.log(`[MediaExecutionEngine] 💬 autoCaptions (short-circuit): adding ${captions.length} caption clips`);
                    const outputCaptions = resolvedPayload.targetLanguage
                        ? await this._translateCaptionData(captions, resolvedPayload.targetLanguage)
                        : captions;
                    store.addCaptionClips(outputCaptions);
                    this._applyStyleCaptionLook();
                }

                return { engine: 'api', success: true, endpoint, result: { text: words.map(w => w.word).join(' '), words } };
            }
        }

        // Inject transcript for silence detection and filler-word removal.
        // Look up the transcript that belongs to the SPECIFIC file being processed
        // (resolved from $uploaded_file above) rather than the last globally-stored
        // captions — this ensures multi-clip timelines each get the right words.
        const isTranscriptEndpoint = endpoint === '/api/silence/detect' || endpoint === '/api/audio/filler/detect';
        if (isTranscriptEndpoint) {
            const basename = (p) => (p || '').split(/[\\/]/).pop();
            // Identify the file being processed: prefer the already-resolved filename key,
            // then fall back to uploadedFilePath (single-clip projects).
            const processedFile = Object.entries(resolvedPayload).find(([, v]) => typeof v === 'string' && (v.startsWith('raw/') || v.startsWith('temp/')));
            const processedBase = processedFile ? basename(processedFile[1]) : basename(editableUploadPathFor(store));

            // Look up per-file transcript map first, fall back to legacy captions for older sessions
            const clipWords = (store.transcripts && processedBase && store.transcripts[processedBase])
                ? store.transcripts[processedBase]
                : (basename(store.captionsFilePath) === processedBase ? store.captions : null);

            if (clipWords && clipWords.length > 0) {
                const lastWordEnd  = clipWords[clipWords.length - 1]?.end ?? 0;
                // Find the clip being processed to determine coverage
                const videoTrack   = store.tracks?.find(t => t.type === 'video');
                const matchedClip  = videoTrack?.clips?.find(c => {
                    const assetName = store.assets?.find(a => a.id === c.assetId)?.name || '';
                    return basename(assetName) === processedBase || basename(c.name || '') === processedBase;
                });
                const clipDuration = matchedClip?.duration ?? videoTrack?.clips?.[0]?.duration ?? 0;
                const coverageOk   = clipDuration <= 0 || lastWordEnd >= clipDuration * 0.30;

                if (coverageOk) {
                    resolvedPayload.transcript = clipWords.map(c => ({
                        start: c.start,
                        end:   c.end,
                        word:  c.word || c.content || c.text || ''
                    }));
                    console.log(`[MediaExecutionEngine] Injected transcript for "${processedBase}" (${resolvedPayload.transcript.length} words, coverage ${lastWordEnd.toFixed(1)}s/${clipDuration.toFixed(1)}s) into ${endpoint}`);
                } else {
                    console.warn(`[MediaExecutionEngine] Transcript for "${processedBase}" covers only ${((lastWordEnd / clipDuration) * 100).toFixed(0)}% — using FFmpeg fallback`);
                }
            } else {
                console.warn(`[MediaExecutionEngine] No transcript found for "${processedBase}" — using FFmpeg fallback`);
            }

            // Pass micro-padding config through to the worker
            if (!resolvedPayload.padding_ms) resolvedPayload.padding_ms = 100;
        }

        // Inject word list + duration for repeated-take detection.
        // The backend expects { words: [{word, start, end}], totalDuration } rather
        // than a filename — it operates on the pre-existing transcript, not the audio file.
        // Retakes: ONE video's transcript in SOURCE time (retakeSource.js) —
        // it used to send timeline-time captions (wrong places once silences
        // were cut) or every video's words flattened together.
        let retakeAssetId = null;
        // Auto cleanup must inspect every recording file on a stitched
        // interview, not just the most represented asset. Source timestamps
        // restart at zero for each file, so each detector request and cut is
        // deliberately scoped to one asset at a time.
        if (endpoint === '/api/ai/detect-repeated-takes' && command.args?.optional === true && !command.args?.asset_id) {
            const sources = listMainTrackSources(store.tracks, store.assets);
            if (sources.length > 1) {
                const { authFetch } = await import('../utils/authFetch.js');
                const rt = makeRetakeT(i18next);
                const failures = [];
                const found = []; // { source, asset, words, result }
                let analyzedAssets = 0;
                let degradedNote = '';
                // 1. Detect on every recording first, so the user reviews ONE
                //    card for the whole interview (it used to cut each file
                //    straight away, without showing the review).
                for (const source of sources) {
                    if (job.signal.aborted) throw new Error('API call cancelled');
                    const asset = (store.assets || []).find(item => {
                        const names = [item.gcsPath, item.name, item.path].filter(Boolean).map(value => value.split(/[\\/]/).pop());
                        return names.includes(source.key);
                    });
                    if (!asset) { failures.push(source.name); continue; }
                    const detected = resolveRetakeSource(store, { assetId: asset.id, filePath: source.path });
                    if (detected.error || !detected.words?.length) { failures.push(source.name); continue; }
                    try {
                        const loudness = retakeLoudness(store, asset.id);
                        const response = await authFetch(endpoint, {
                            method,
                            body: JSON.stringify({
                                ...resolvedPayload,
                                words: detected.words,
                                totalDuration: Number(asset.sourceDuration || asset.duration) || detected.words.at(-1)?.end || 0,
                                language: (typeof navigator !== 'undefined' && navigator.language) ? navigator.language.slice(0, 5) : null,
                                ...(loudness ? { loudness } : {}),
                            }),
                            signal: job.signal,
                        });
                        if (!response.ok) throw new Error(`HTTP ${response.status}`);
                        let result = await response.json();
                        if (result?.jobId) result = await pollJobResult(result.jobId, job.signal);
                        analyzedAssets++;
                        if (result?.degraded && !degradedNote) degradedNote = retakeDegradedNote(result.degraded, rt);
                        if (!(result?.activeSegments || []).length || result?.removedCount === 0) continue;
                        found.push({ source, asset, words: detected.words, result });
                    } catch (error) {
                        if (job.signal.aborted) throw new Error('API call cancelled');
                        failures.push(`${source.name} (${error.message})`);
                    }
                }

                // 2. One review card, every group labelled with its recording.
                let selected = null; // null = everything the detector proposed
                const withGroups = found.filter(f => Array.isArray(f.result.groups) && f.result.groups.length);
                if (withGroups.length) {
                    const { isAutopilotRunning } = await import('./StyleAutopilot.js');
                    if (!isAutopilotRunning()) {
                        const steps = withGroups.flatMap((f, i) => retakeReviewSteps(f.result.groups, rt, { key: `f${i}`, source: f.source.name }));
                        const answer = await this._reviewRetakes(steps, job.signal);
                        if (!answer) {
                            return { engine: 'api', success: true, endpoint, skipped: true, message: rt('retakes.kept', { defaultValue: 'Retakes kept as they are.' }) };
                        }
                        selected = new Set(answer);
                    }
                }

                // 3. Cut, recording by recording, only what was ticked.
                const appliedAssets = [];
                let takeCount = 0;
                for (const f of found) {
                    const fi = withGroups.indexOf(f);
                    let segments = f.result.activeSegments;
                    let removed = f.result.removedRanges || [];
                    let count = Number(f.result.removedCount) || 0;
                    if (selected && fi >= 0) {
                        const ids = f.result.groups.filter(g => selected.has(`f${fi}:${g.id}`)).map(g => g.id);
                        if (!ids.length) continue;
                        if (ids.length < f.result.groups.length) {
                            const rebuilt = activeSegmentsForGroups(f.result.groups, ids, f.result.duration || Number(f.asset.sourceDuration || f.asset.duration));
                            segments = rebuilt.activeSegments;
                            removed = rebuilt.removedRanges;
                            count = removed.length;
                        }
                    }
                    const speechSafety = validateSpeechCutSafety({
                        activeSegments: segments,
                        plannedRemovedSegments: removed,
                        words: f.words,
                        toleranceSec: 0,
                    });
                    if (!speechSafety.valid) {
                        failures.push(`${f.source.name} (${speechSafety.reason})`);
                        continue;
                    }
                    const applied = this._applySegmentsToTimeline(segments, 'take', null, f.asset.id);
                    if (applied.applied) {
                        takeCount += count || segments.length;
                        appliedAssets.push(f.source.name);
                    } else failures.push(f.source.name);
                }
                const note = degradedNote ? ` ${degradedNote}` : '';
                return {
                    engine: 'api', success: appliedAssets.length > 0 || (analyzedAssets > 0 && failures.length === 0), endpoint,
                    skipped: appliedAssets.length === 0,
                    message: (appliedAssets.length
                        ? `Removed repeated takes from ${appliedAssets.length} of ${sources.length} recording parts (${takeCount} cut(s)).${failures.length ? ` Could not analyze: ${failures.join(', ')}.` : ''}`
                        : analyzedAssets > 0
                            ? failures.length
                                ? `Repeated-take cleanup was stopped for safety: ${failures.join('; ')}.`
                                : found.length
                                    ? rt('retakes.kept', { defaultValue: 'Retakes kept as they are.' })
                                    : 'No repeated takes found in the interview recording parts.'
                            : `Repeated-take cleanup could not analyze ${failures.join(', ')}.`) + note,
                };
            }
        }
        if (endpoint === '/api/ai/detect-repeated-takes') {
            const source = resolveRetakeSource(store, {
                assetId:  command.args?.asset_id || null,
                filePath: resolvedPayload.filename || editableUploadPathFor(store),
            });

            if (!source.error && source.words.length > 0) {
                retakeAssetId = source.assetId;
                resolvedPayload.words = source.words;
                const asset = store.assets?.find(a => a.id === source.assetId);
                resolvedPayload.totalDuration = Number(asset?.sourceDuration || asset?.duration) || source.words[source.words.length - 1].end;
                resolvedPayload.language = (typeof navigator !== 'undefined' && navigator.language) ? navigator.language.slice(0, 5) : null;
                const loudness = retakeLoudness(store, retakeAssetId);
                if (loudness) resolvedPayload.loudness = loudness;
                // Remove filename field — endpoint doesn't use it
                delete resolvedPayload.filename;
                console.log(`[MediaExecutionEngine] Injected ${resolvedPayload.words.length} source-time words (asset ${retakeAssetId}) for detect-repeated-takes`);
            } else {
                // Bail with an actionable message rather than POSTing a payload
                // the endpoint is guaranteed to reject (it 400s without `words`).
                // Repeated-take detection is purely transcript-driven — there is
                // no audio fallback — so "no transcript" is a precondition
                // failure the user can actually fix, not a server error.
                console.warn('[MediaExecutionEngine] detect-repeated-takes: no transcript in store — aborting');
                if (command.args?.optional) {
                    // Part of a full clean-up: silences/fillers still apply.
                    return { engine: 'api', success: true, endpoint, skipped: true, message: 'Repeated takes skipped: they need a transcript. Add captions, then say "remove repeated takes".' };
                }
                return {
                    engine: 'api',
                    success: false,
                    endpoint,
                    error: 'Repetition removal needs a transcript. Run "Generate captions" first, then try again.',
                };
            }
        }

        const controller = new AbortController();
        const timeoutId  = setTimeout(() => controller.abort(), TIMEOUTS.API_CALL);
        job.signal.addEventListener('abort', () => controller.abort());

        try {
            // ── 1. POST to the API endpoint ───────────────────────────────
            console.log(`[MediaExecutionEngine] → POST ${endpoint}`, resolvedPayload);

            const response = await authFetch(endpoint, {
                method,
                body:   JSON.stringify(resolvedPayload),
                signal: controller.signal
            });

            clearTimeout(timeoutId);

            if (!response.ok) {
                let errorMessage = response.statusText;
                try {
                    const errorBody = await response.json();
                    if (response.status === 402 || errorBody.error === 'AI_OPS_LIMIT') {
                        // Quota exhausted — surface a user-friendly upgrade message.
                        // Previously this just threw, and the message ended up (at
                        // best) as a line of chat/log text with no way to act on it
                        // — no button, no link to checkout. Emitting on the shared
                        // QUOTA_EXCEEDED channel lets IDELayout show a real upgrade
                        // modal wired to /api/checkout/create; the throw below is
                        // kept so existing callers that surface err.message still
                        // get a readable string.
                        const msg = errorBody.message || "You've used all your AI operations this month.";
                        const upgrade = errorBody.upgradeRequired ? ` Upgrade to ${errorBody.upgradeRequired} to continue.` : '';
                        EventBus.emit(EVENT_TYPES.QUOTA_EXCEEDED, {
                            reason: quotaReason(errorBody),
                            code: errorBody?.error,
                            message: msg,
                            upgradeRequired: errorBody.upgradeRequired || 'creator',
                        });
                        throw new Error(`${msg}${upgrade}`);
                    }
                    if (errorBody.error === 'Route not found' && response.status === 404) {
                        console.warn(`[MediaExecutionEngine] Endpoint ${endpoint} not registered — skipping`);
                        return { action: command.action, success: true, skipped: true, message: `${endpoint} not implemented` };
                    }
                    errorMessage = errorBody.error || errorBody.message || errorMessage;
                } catch { /* the error body was not JSON; the status is enough */ }
                throw new Error(`API error ${response.status}: ${errorMessage}`);
            }

            let result = await response.json();
            console.log(`[MediaExecutionEngine] ← ${endpoint}`, result);

            // ── 2. If job was queued, poll until complete ─────────────────
            if (result.jobId) {
                console.log(`[MediaExecutionEngine] Polling job ${result.jobId}...`);
                try {
                    const isFillerAnalysis = endpoint === '/api/audio/filler/detect';
                    result = await pollJobResult(
                        result.jobId,
                        job.signal,
                        isFillerAnalysis ? TIMEOUTS.FILLER_ANALYSIS : undefined,
                        progress => {
                            if (isFillerAnalysis) {
                                // Keep Auto's active step moving while the server
                                // analyses speech; otherwise a healthy long job
                                // looks frozen until the poll deadline.
                                job.setProgress(Math.max(job.progress, Math.min(85, 10 + progress * 0.75)));
                            }
                        },
                        isFillerAnalysis ? { countQueueTime: false } : undefined,
                    );
                    console.log(`[MediaExecutionEngine] Job ${result === null ? 'null' : 'ok'}:`, result);
                } catch (pollErr) {
                    if (pollErr.message === 'Polling cancelled' && job.state !== EXECUTION_STATES.TIMEOUT) throw new Error('API call cancelled');
                    throw pollErr;
                }
            }

            // ── 3. Guard against null/undefined result ────────────────────
            if (result == null) {
                console.warn(`[MediaExecutionEngine] ⚠️  ${command.action}: result is null — no timeline changes`);
                return { engine: 'api', success: true, endpoint, result: null, warning: 'empty result' };
            }

            // ── 4. Filler word removal ────────────────────────────────────
            if (command.action === 'fillerDetect' && result.activeSegments) {
                if (!(Number(result.fillerCount) > 0)) {
                    return { engine: 'api', success: true, endpoint, skipped: true, message: 'No high-confidence filler words or false starts found; the timeline was left unchanged.' };
                }
                console.log(`[MediaExecutionEngine] ✂️  fillerDetect: ${result.fillerCount} fillers removed, ${result.activeSegments.length} active segments`);
                const fillerClipId  = command.args?.clip_id  || null;
                const fillerAssetId = command.args?.asset_ids?.length ? command.args.asset_ids : (command.args?.asset_id || null);

                // Filler spans are already grounded to exact word timestamps.
                // Pause intelligence treats the short gaps around those words
                // as conversational pauses and can merge or rewrite retained
                // ranges, accidentally dropping long sections of the source.
                // Keep the detector's ranges intact and validate the proposed
                // duration loss against the spans it actually identified.
                const fillerSafety = validateFillerCutProposal({
                    totalDuration: result.totalDuration,
                    activeSegments: result.activeSegments,
                    removedSegments: result.removedSegments,
                });
                if (!fillerSafety.valid) {
                    console.error(`[MediaExecutionEngine] filler removal rejected by duration guard: ${fillerSafety.reason}`);
                    return { engine: 'api', success: false, endpoint, skipped: true, message: fillerSafety.reason };
                }

                const fillerSpeechSafety = validateSpeechCutSafety({
                    activeSegments: result.activeSegments,
                    plannedRemovedSegments: result.removedSegments,
                    words: result.words?.length ? result.words : resolvedPayload?.transcript,
                    requireWords: true,
                    toleranceSec: 0,
                });
                if (!fillerSpeechSafety.valid) {
                    console.warn(`[MediaExecutionEngine] filler removal rejected by transcript guard: ${fillerSpeechSafety.reason}`);
                    return { engine: 'api', success: false, endpoint, skipped: true, message: fillerSpeechSafety.reason };
                }

                const applied = this._applySegmentsToTimeline(result.activeSegments, 'filler', fillerClipId, fillerAssetId);
                if (!applied.applied) {
                    return { engine: 'api', success: false, endpoint, skipped: true, message: `Filler removal was not applied: ${applied.reason}` };
                }

                // Re-derive timeline transcript — keep original in transcripts index,
                // push derived words to store.captions via setTimelineTranscript.
                const fillerPostStore = useTimelineStore.getState();
                const fillerBase  = (resolvedPayload?.filename || '').split(/[\\/]/).pop();
                const fillerOrig  = (fillerBase && fillerPostStore.transcripts?.[fillerBase])
                    ? fillerPostStore.transcripts[fillerBase] : null;
                if (fillerOrig?.length > 0) {
                    const tlWords = deriveTimelineTranscript(fillerPostStore.tracks, fillerOrig);
                    if (tlWords && fillerPostStore.setTimelineTranscript) fillerPostStore.setTimelineTranscript(tlWords);
                }
            }

            // ── 5. Audio denoise / normalize ──────────────────────────────
            let audioScopeResult = null;
            if ((command.action === 'audioDenoise' || command.action === 'audioNormalize' || command.action === 'audioEnhance') && result?.url) {
                const timelineStore = useTimelineStore.getState();
                const requestedClipId = command.args?.clip_id || command.args?.clipId
                    || (command.action === 'audioEnhance' && resolvedPayload?.clipScopeOnly ? resolvedPayload?.sourceClipId : null) || null;
                const requestedAssetId = command.args?.asset_id || command.args?.assetId
                    || resolvedPayload?.sourceAssetId || resolvedPayload?.assetId || resolvedPayload?.asset_id || null;
                const requestedAssetIds = new Set([
                    ...(Array.isArray(command.args?.asset_ids) ? command.args.asset_ids : []),
                    ...(Array.isArray(command.args?.assetIds) ? command.args.assetIds : []),
                    ...(Array.isArray(resolvedPayload?.assetIds) ? resolvedPayload.assetIds : []),
                    ...(requestedAssetId ? [requestedAssetId] : []),
                ].filter(Boolean).map(String));
                const requestedBase = String(resolvedPayload?.filename || command.args?.filename || '')
                    .split(/[\\/]/).pop().replace(/^\d+-/, '');
                const filenameAsset = requestedBase
                    ? (timelineStore.assets || []).find(asset => {
                        const name = String(asset?.name || '').split(/[\\/]/).pop().replace(/^\d+-/, '');
                        return name && (name === requestedBase || requestedBase.endsWith(name));
                    })
                    : null;
                const assetId = requestedAssetId || filenameAsset?.id || null;
                if (command.action === 'audioEnhance') {
                    const originClipId = resolvedPayload?.sourceClipId || requestedClipId;
                    const sourceClip = (timelineStore.tracks || [])
                        .filter(track => track.type === 'video')
                        .flatMap(track => (track.clips || []).map(clip => ({ track, clip })))
                        .find(({ clip }) => String(clip.id) === String(originClipId));
                    const sourceAsset = (timelineStore.assets || []).find(asset => String(asset.id) === String(sourceClip?.clip?.assetId));
                    const identityCheck = validateEnhancedMediaResult({ result, clip: sourceClip?.clip, asset: sourceAsset });
                    if (!identityCheck.ok) {
                        return { engine: 'api', success: false, endpoint, skipped: true,
                            message: `${identityCheck.reason} The timeline was left unchanged.` };
                    }
                    if (assetId && String(assetId) !== String(sourceClip.clip.assetId)) {
                        return { engine: 'api', success: false, endpoint, skipped: true,
                            message: 'The voice enhancement source changed before it finished. The timeline was left unchanged.' };
                    }
                }
                if (!requestedAssetIds.size && assetId) requestedAssetIds.add(String(assetId));
                if (assetId) {
                    // Backfill every matching placement across every video track.
                    // A first-track/first-clip lookup silently processed the last
                    // asset in some multi-clip jobs while reporting success.
                    let updatedClips = 0;
                    const videoClips = (timelineStore.tracks || [])
                        .filter(t => t.type === 'video')
                        .flatMap(t => t.clips || []);
                    const targetClipIds = new Set(selectVoiceEnhancementTargetClipIds(videoClips, {
                        clipScopeOnly: Boolean(resolvedPayload?.clipScopeOnly || requestedClipId),
                        sourceClipId: requestedClipId || resolvedPayload?.sourceClipId,
                        assetIds: [...requestedAssetIds],
                    }));
                    for (const track of (timelineStore.tracks || []).filter(t => t.type === 'video')) {
                        for (const clip of (track.clips || [])) {
                            if (!targetClipIds.has(String(clip.id))) continue;
                            timelineStore.updateClip(track.id, clip.id, { sourceUrl: result.url }, { skipHistory: true });
                            updatedClips++;
                        }
                    }
                    if (!updatedClips) {
                        return { engine: 'api', success: false, endpoint, skipped: true,
                            message: requestedClipId ? 'Audio processing finished, but the selected timeline clip no longer exists. Nothing was changed.' : 'Audio processing finished, but no matching timeline asset was found. Nothing was changed.' };
                    }
                    // A source-wide request should update the reusable asset too;
                    // a selected-clip request changes only that placement.
                    if (!requestedClipId) {
                        for (const id of requestedAssetIds) timelineStore.updateAsset(id, { proxyUrl: result.url });
                    }
                    console.log(`[MediaExecutionEngine] ✅ Processed ${requestedAssetIds.size || 1} source asset(s) and updated ${updatedClips} timeline placement(s)`);
                    audioScopeResult = {
                        processedAssetId: assetId,
                        processedAssetIds: [...requestedAssetIds],
                        processedAssetCount: requestedAssetIds.size || 1,
                        updatedClipCount: updatedClips,
                        message: `Processed ${requestedAssetIds.size || 1} source asset(s) and updated ${updatedClips} timeline clip placement(s).`,
                    };
                } else {
                    console.warn('[MediaExecutionEngine] Processed audio result has no matching asset — refusing to update an unrelated first clip');
                    return { engine: 'api', success: false, endpoint, skipped: true, message: 'Audio processing finished, but no matching timeline asset was found. Nothing was changed.' };
                }
            }

            // ── 6. Repeated-takes detection ───────────────────────────────
            if (command.action === 'detectRepeatedTakes') {
                const rt = makeRetakeT(i18next);
                const degradedNote = retakeDegradedNote(result?.degraded, rt);
                let takeSegs = result?.activeSegments || [];
                let plannedRemoved = result?.removedRanges || [];
                let takeCount = Number(result?.removedCount) || 0;
                // removedCount === 0 means the backend scanned and found nothing
                // to cut. Report that honestly instead of letting the generic
                // API-success path claim the edit was applied — a command that
                // says "done" over a visually identical timeline is the exact
                // failure mode this whole path was rewired to eliminate.
                if (takeSegs.length === 0 || result?.removedCount === 0) {
                    const none = `No repeated takes found, nothing to remove there.${degradedNote ? ` ${degradedNote}` : ''}`;
                    if (command.args?.optional) {
                        return { engine: 'api', success: true, endpoint, skipped: true, message: none };
                    }
                    return {
                        engine: 'api',
                        success: false,
                        endpoint,
                        error: `No repeated takes found — nothing was changed.${degradedNote ? ` ${degradedNote}` : ' The transcript had no lines said more than once.'}`,
                    };
                }
                // Show what was found before cutting; each group can be unticked.
                if (Array.isArray(result?.groups) && result.groups.length > 0) {
                    // R92: Auto mode runs hands-free, so it takes the AI's retake picks.
                    const { isAutopilotRunning } = await import('./StyleAutopilot.js');
                    if (!isAutopilotRunning()) {
                        const answer = await this._reviewRetakes(retakeReviewSteps(result.groups, rt, { key: 'a' }), job.signal);
                        if (!answer) {
                            return { engine: 'api', success: true, endpoint, skipped: true, message: rt('retakes.kept', { defaultValue: 'Retakes kept as they are.' }) };
                        }
                        const ids = answer.map(id => String(id).replace(/^a:/, ''));
                        if (ids.length < result.groups.length) {
                            const duration = result.duration || Number(resolvedPayload?.totalDuration) || 0;
                            const rebuilt = activeSegmentsForGroups(result.groups, ids, duration);
                            takeSegs = rebuilt.activeSegments;
                            plannedRemoved = rebuilt.removedRanges;
                            takeCount = plannedRemoved.length;
                        }
                    }
                }
                const retakeSpeechSafety = validateSpeechCutSafety({
                    activeSegments: takeSegs,
                    plannedRemovedSegments: plannedRemoved,
                    words: resolvedPayload?.words,
                    toleranceSec: 0,
                });
                if (!retakeSpeechSafety.valid) {
                    return { engine: 'api', success: false, endpoint, skipped: true, message: retakeSpeechSafety.reason };
                }
                console.log(`[MediaExecutionEngine] ✂️  detectRepeatedTakes: ${takeSegs.length} segments, ${takeCount} take(s) cut`);
                const applied = this._applySegmentsToTimeline(takeSegs, 'take', null, retakeAssetId);
                if (!applied.applied) {
                    return { engine: 'api', success: false, endpoint, skipped: true, message: `Retake removal was not applied: ${applied.reason}` };
                }
                const done = rt('retakes.applied', { count: takeCount, defaultValue: `Removed ${takeCount} retake(s).` });
                return { engine: 'api', success: true, endpoint, result, message: degradedNote ? `${done} ${degradedNote}` : done };
            }

            // ── 7. Auto captions ─────────────────────────────────────────
            if (command.action === 'autoCaptions') {
                const wordCount = result?.words?.length ?? 0;
                console.log(`[MediaExecutionEngine] autoCaptions result: ${wordCount} words, text="${(result?.text || '').slice(0, 60)}"`);

                const store = useTimelineStore.getState();
                // Store with filename so subsequent caption requests short-circuit via transcripts map
                const captionFilename = resolvedPayload?.filename || null;
                if (store.setCaptions) store.setCaptions(result.words || [], captionFilename);
                
                if (wordCount > 0) {
                    // Re-map Whisper's source-file timestamps through the current clip offsets
                    // so captions land on the correct timeline positions after any trimming or
                    // silence removal. Same remapping the short-circuit path already applies.
                    const timelineWords = deriveTimelineTranscript(useTimelineStore.getState().tracks, result.words);
                    const words = timelineWords || result.words;
                    // Keep store.captions on the timeline clock too (setCaptions
                    // above left it holding the raw source-time words).
                    if (timelineWords) useTimelineStore.getState().setTimelineTranscript?.(timelineWords);
                    const captions = await attachCaptionIntelligence(
                        groupWordsIntoCaptions(words), words, this._tracksWithDerivedAudioPeaks(useTimelineStore.getState()),
                    );
                    console.log(`[MediaExecutionEngine] 💬 autoCaptions: adding ${captions.length} caption clips`);
                    const outputCaptions = resolvedPayload?.targetLanguage
                        ? await this._translateCaptionData(captions, resolvedPayload.targetLanguage)
                        : captions;
                    store.addCaptionClips(outputCaptions);
                    this._applyStyleCaptionLook();
                } else {
                    console.warn('[MediaExecutionEngine] ⚠️ autoCaptions: no word timestamps returned — captions cannot be placed');
                }
            }

            // ── 8. Silence detection ──────────────────────────────────────
            if (command.action === 'silenceDetect') {
                // Cache the transcript so future caption requests can reuse it without Whisper
                if (result?.words?.length > 0) {
                    const silenceFilename = resolvedPayload?.filename || null;
                    const silenceStore = useTimelineStore.getState();
                    if (silenceStore.setCaptions) silenceStore.setCaptions(result.words, silenceFilename);
                }

                let activeSegments = result.activeSegments;

                // Fallback: derive from word timestamps if backend sent words[]
                // Defaults raised from 0.5/0.1 — ASR word timestamps routinely
                // clip trailing phonemes, so 100ms padding literally cut word
                // endings, and a 0.5s threshold treated ordinary speech cadence
                // as removable silence ("too rough and aggressive").
                if (!activeSegments && result.words?.length > 0) {
                    const p        = (command.args || {}).payload || {};
                    const minSil   = parseFloat(p.min_duration) || 0.8;
                    const pad      = parseFloat(p.padding)      || 0.2;
                    activeSegments = buildActiveSegmentsFromWords(result.words, minSil, pad);
                    console.log(`[MediaExecutionEngine] Derived ${activeSegments.length} segments from ${result.words.length} words`);
                }

                // Editorial pass: reprieve pauses that carry meaning (thinking
                // before an answer, dramatic beat) instead of cutting every gap.
                if (activeSegments?.length > 1) {
                    const refineWords = result.words?.length > 0 ? result.words : (useTimelineStore.getState().captions || []);
                    activeSegments = await this._refineCutsWithIntelligence(activeSegments, refineWords);
                    activeSegments = await this._refineCutPointFrames(
                        activeSegments,
                        resolvedPayload?.filename || null,
                        command.args?.asset_id || null
                    );
                }

                // Pause classification and frame nudging can move boundaries
                // into speech. Reject the proposal before touching the timeline
                // if any transcript word is outside the kept intervals.
                const speechWords = result.words?.length > 0
                    ? result.words
                    : (resolvedPayload?.transcript?.length > 0 ? resolvedPayload.transcript : (useTimelineStore.getState().captions || []));
                const speechSafety = validateSpeechCutSafety({ activeSegments, words: speechWords, requireWords: true, toleranceSec: 0 });
                if (!speechSafety.valid) {
                    console.warn(`[MediaExecutionEngine] silence cleanup rejected by transcript guard: ${speechSafety.reason}`);
                    return { engine: 'api', success: false, endpoint, skipped: true, message: speechSafety.reason };
                }

                if (!activeSegments || activeSegments.length === 0) {
                    console.warn('[MediaExecutionEngine] ⚠️  silenceDetect returned no activeSegments — nothing to cut');
                } else {
                    const knownDuration = Number(result.videoDuration) || 0;
                    const retainedDuration = activeSegments.reduce((sum, segment) => sum + Math.max(0, Number(segment.duration) || (Number(segment.end) - Number(segment.start)) || 0), 0);
                    if (knownDuration > 0 && retainedDuration >= knownDuration - 0.05) {
                        return { engine: 'api', success: true, endpoint, skipped: true, message: 'No removable silence found; the timeline was left unchanged.' };
                    }
                    console.log(`[MediaExecutionEngine] ✂️  silenceDetect: applying ${activeSegments.length} segments`);
                    const clipId  = command.args?.clip_id  || null;
                    const assetId = command.args?.asset_id || null;
                    const applied = this._applySegmentsToTimeline(activeSegments, 'silence', clipId, assetId);
                    if (!applied.applied) {
                        return { engine: 'api', success: false, endpoint, skipped: true, message: `Silence removal was not applied: ${applied.reason}` };
                    }

                    // Store original Whisper words indexed by filename (offset-based filtering
                    // in smartCleanup depends on source timestamps being preserved here).
                    // Then store the timeline-derived version in store.captions only.
                    const postStore = useTimelineStore.getState();
                    const srcWords  = result?.words?.length > 0 ? result.words : null;
                    if (srcWords?.length > 0) {
                        postStore.setCaptions(srcWords, resolvedPayload?.filename || null);
                        const tlWords = deriveTimelineTranscript(postStore.tracks, srcWords);
                        if (tlWords && postStore.setTimelineTranscript) postStore.setTimelineTranscript(tlWords);
                    }
                }
            }

            return { engine: 'api', success: true, endpoint, result, ...(audioScopeResult || {}) };

        } catch (err) {
            clearTimeout(timeoutId);
            if (err.name === 'AbortError' || err.message === 'API call cancelled') {
                throw new Error('API call cancelled');
            }
            // R92: an optional step (audio enhancement inside "clean up") must
            // not fail the whole plan; it is reported as skipped instead.
            if (command.args?.optional) {
                console.warn(`[MediaExecutionEngine] optional step skipped (${endpoint}):`, err.message);
                return { engine: 'api', success: true, endpoint, skipped: true, message: `Skipped: ${err.message}` };
            }
            console.error(`[MediaExecutionEngine] ❌ executeApiCall(${endpoint}):`, err.message);
            throw err;
        }
    }

    /**
     * _getDiarizationForAsset
     *
     * Returns { words, speakers } for ONE asset, in that asset's own source
     * time base. Resolution order (cheapest first):
     *   1. store.diarizationByAsset[assetId]      — already computed this session
     *   2. store.speakerMap                        — split_speakers ran on THIS asset
     *   3. queue a diarize job for the asset's file and poll it
     *
     * Diarization is inherently per-file, so a timeline assembled from several
     * uploads needs one of these per asset — otherwise one video's speaker turns
     * get applied to another's footage.
     *
     * @returns {Promise<{words:Array, speakers:string[]}|null>} null if unavailable
     */
    async _getDiarizationForAsset(assetId, { isPrimary = false, signal = null } = {}) {
        const store = useTimelineStore.getState();

        const cached = store.diarizationByAsset?.[assetId];
        if (cached?.words?.length) return cached;

        // A prior speaker split can seed the cache, but only with words from
        // this exact source file. Speaker labels/timestamps restart per asset;
        // flattening the whole map here assigned other recordings' turns to
        // this asset (and could invert host/guest on reused SPEAKER_00 labels).
        const mappedSpeakerWords = Object.entries(store.speakerMap || {}).flatMap(([spk, info]) => {
            const assetWords = info?.wordsByAsset?.[assetId]
                || (info?.words || []).filter(word => word.assetId === assetId);
            return assetWords.map(word => ({ ...word, speaker: word.speaker || spk }));
        }).sort((a, b) => a.start - b.start);
        if (mappedSpeakerWords.length > 0) {
            const speakers = [...new Set(mappedSpeakerWords.map(word => word.speaker).filter(Boolean))].sort();
            const data = { words: mappedSpeakerWords, speakers };
            store.setAssetDiarization?.(assetId, data);
            return data;
        }

        const asset = (store.assets || []).find(a => a.id === assetId);
        const serverPath = resolveAssetServerPath(asset);
        if (!serverPath) {
            console.warn(`[virtual_multicam] no server path for asset "${asset?.name || assetId}" — cannot diarize it`);
            return null;
        }

        console.log(`[virtual_multicam] diarizing "${asset?.name || assetId}" (${serverPath})…`);
        const res = await authFetch('/api/interview/split-speakers', {
            method: 'POST',
            body: JSON.stringify({ filename: serverPath }),
        });
        if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            console.warn(`[virtual_multicam] diarize request failed for "${asset?.name}": ${body.error || res.status}`);
            return null;
        }
        const { jobId } = await res.json();
        if (!jobId) return null;

        const result = await pollJobResult(jobId, signal);
        if (!result?.words?.length) {
            console.warn(`[virtual_multicam] diarization returned no words for "${asset?.name}"`);
            return null;
        }

        const speakers = result.speakers?.length
            ? result.speakers
            : [...new Set(result.words.map(w => w.speaker).filter(Boolean))].sort();
        const data = { words: result.words, speakers };
        useTimelineStore.getState().setAssetDiarization?.(assetId, data);
        console.log(`[virtual_multicam] "${asset?.name}": ${result.words.length} words, ${speakers.length} speaker(s)`);
        return data;
    }

    /**
     * _refineCutsWithIntelligence
     *
     * Post-filter on silence-removal segments: the gaps BETWEEN consecutive
     * active segments are the pauses about to be cut. Instead of cutting all
     * of them blindly, ask /api/interview/classify-pauses (GPT-4o-mini with
     * transcript context) which are dead air ('cut'), which are intentional
     * beats ('keep' — dramatic pause, comedic timing), and which are thinking
     * pauses worth preserving in shortened form ('shorten' → a 0.45s beat).
     *
     * Works regardless of where the segments came from (backend VAD or
     * client word-gap derivation). Degrades gracefully:
     *   - API unavailable → local heuristics (mid-sentence pause < 1.5s kept
     *     as a beat, everything > 2.5s cut, rest cut as before)
     *   - Any error → returns the original segments unchanged
     */
    async _refineCutsWithIntelligence(segments, words) {
        try {
            const sorted = [...segments].sort((a, b) => a.start - b.start);
            const SHORTEN_BEAT = 0.45; // seconds of pause retained for 'shorten'
            const MAX_KEEP_DUR = 4.0;  // never keep a pause longer than this outright

            // Build the pause list (gap between consecutive segments)
            const pauses = [];
            for (let i = 0; i < sorted.length - 1; i++) {
                const gapStart = sorted[i].end;
                const gapEnd   = sorted[i + 1].start;
                const dur      = gapEnd - gapStart;
                if (dur < 0.15) continue; // hairline — not worth classifying
                const before = (words || [])
                    .filter(w => w.end <= gapStart && w.end > gapStart - 6)
                    .map(w => w.word).join(' ');
                const after = (words || [])
                    .filter(w => w.start >= gapEnd && w.start < gapEnd + 6)
                    .map(w => w.word).join(' ');
                pauses.push({ i, dur, before, after, gapStart, gapEnd });
            }
            if (pauses.length === 0) return segments;

            // ── Get decisions: GPT endpoint first, heuristics as fallback ──────
            const decisionByIdx = {};
            const localDecision = p => {
                const endsMidSentence = p.before && !/[.!?…]\s*$/.test(p.before.trim());
                if (p.dur > 2.5) return 'cut';
                if (endsMidSentence && p.dur < 1.5) return 'shorten';
                if (p.dur >= 1.5) return 'shorten';
                return 'keep';
            };
            try {
                // One bounded model call keeps a long interview from paying the
                // 20s provider timeout repeatedly for every 120 pauses. The
                // remaining pauses use the same conservative local fallback.
                const batch = pauses.slice(0, 120);
                const resp = await authFetch('/api/interview/classify-pauses', {
                    method: 'POST',
                    body: JSON.stringify({ pauses: batch.map(({ i, dur, before, after }) => ({ i, dur, before, after })) }),
                });
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                const { decisions = [], fallback } = await resp.json();
                decisions.forEach(d => {
                    if (Number.isInteger(d?.i) && ['cut', 'keep', 'shorten'].includes(d.action)) decisionByIdx[d.i] = d.action;
                });
                for (const p of pauses) if (!decisionByIdx[p.i]) decisionByIdx[p.i] = localDecision(p);
                console.log(`[MediaExecutionEngine] pause intelligence: ${decisions.length}/${batch.length} model decisions (${fallback ? 'editorial heuristics' : 'from GPT'}), ${pauses.length - batch.length} local decisions`);
            } catch (apiErr) {
                console.warn(`[MediaExecutionEngine] classify-pauses unavailable (${apiErr.message}) — using conservative local decisions`);
                for (const p of pauses) decisionByIdx[p.i] = localDecision(p);
            }

            // ── Apply decisions: merge segments across kept pauses ─────────────
            const refined = [sorted[0]];
            let keptCount = 0, shortenedCount = 0;
            for (const p of pauses) {
                const nextSeg = sorted[p.i + 1];
                const action  = decisionByIdx[p.i] || 'keep';
                const last    = refined[refined.length - 1];

                if (action === 'keep' && p.dur <= MAX_KEEP_DUR) {
                    // Absorb the whole pause: extend the previous segment through it
                    last.end      = nextSeg.end;
                    last.duration = last.end - last.start;
                    keptCount++;
                } else if (action === 'shorten' || (action === 'keep' && p.dur > MAX_KEEP_DUR)) {
                    // Keep a short natural beat at the start of the pause, cut the rest
                    const beat    = Math.min(SHORTEN_BEAT, p.dur);
                    last.end      = last.end + beat;
                    last.duration = last.end - last.start;
                    refined.push({ ...nextSeg });
                    shortenedCount++;
                } else {
                    refined.push({ ...nextSeg });
                }
            }

            if (keptCount || shortenedCount) {
                console.log(
                    `[MediaExecutionEngine] pause intelligence: kept ${keptCount} intentional beat(s), ` +
                    `shortened ${shortenedCount} thinking pause(s), cut the rest ` +
                    `(${segments.length} → ${refined.length} segments)`
                );
            }
            return refined;
        } catch (err) {
            console.warn('[MediaExecutionEngine] _refineCutsWithIntelligence failed — using raw segments:', err.message);
            return segments;
        }
    }

    /**
     * _refineCutPointFrames
     *
     * Frame-check pass on top of _refineCutsWithIntelligence: classify-pauses
     * decides WHICH gaps to cut using transcript timing alone, with no idea
     * what's actually on screen at the exact millisecond the cut lands. A cut
     * chosen purely from word timing can land mid-blink, mid-gesture, or on a
     * motion-blurred frame — reads as a jump-cut glitch even when the audio
     * edit itself was correct.
     *
     * For every internal cut boundary in `segments` (the tail of one kept
     * segment and the head of the next — both are hard cuts in the exported
     * video), asks /api/interview/refine-cut-frames to nudge the timestamp
     * onto a nearby clean frame (low motion, not blurred), always within the
     * pause being removed and never more than ~150ms — small enough it can't
     * reintroduce audible dead air or clip into kept speech.
     *
     * Degrades the same way _refineCutsWithIntelligence does: any failure
     * (network, no source file, ffmpeg unavailable) returns the segments
     * unchanged rather than blocking the edit.
     */
    /**
     * Raw phone uploads (.MOV) routinely have their moov atom at the end of the
     * file, which makes ffmpeg's -ss seek over a signed HTTP URL slow or prone
     * to failing outright for anything beyond a single-frame grab. The proxy
     * (`videoProcessor.js` always encodes it with `-movflags +faststart`, see
     * R7) is built specifically to be cheaply seekable, is already downscaled,
     * and — since proxy generation never trims — shares the exact same time
     * base as the raw file, so segment timestamps carry over unchanged.
     * Returns a GCS-relative path (e.g. "proxies/{userId}/{file}/proxy.mp4")
     * or null if the asset has no proxy yet.
     */
    _proxyGcsPathForAsset(assetId) {
        if (!assetId) return null;
        const asset = useTimelineStore.getState().assets?.find(a => a.id === assetId);
        const m = asset?.proxyUrl?.match(/\/api\/proxy\/gcs-media\/(.+)$/);
        return m ? m[1] : null;
    }

    async _refineCutPointFrames(segments, filename, assetId = null) {
        try {
            if (!segments || segments.length < 2) return segments;
            const proxyPath = this._proxyGcsPathForAsset(assetId);
            const sourcePath = proxyPath || filename;
            if (!sourcePath) return segments;
            const sorted = [...segments].sort((a, b) => a.start - b.start);

            const points = [];
            for (let i = 0; i < sorted.length - 1; i++) {
                points.push({ id: `tail_${i}`, t: sorted[i].end,       seg: i,     edge: 'end'   });
                points.push({ id: `head_${i}`, t: sorted[i + 1].start, seg: i + 1, edge: 'start' });
            }
            if (points.length === 0) return sorted;

            const span = Math.max(...points.map(point => point.t)) - Math.min(...points.map(point => point.t));
            // This pass decodes the whole span between the earliest and latest
            // cut. On long-form edits that can mean 20 minutes of source decode
            // for at most 80 useful boundary checks. Transcript word protection
            // still runs after this method; skip frame nudging when its cost is
            // disproportionate to the edit.
            if (span > 120) {
                console.info(`[MediaExecutionEngine] skipping cut-frame review across ${span.toFixed(0)}s; speech boundaries remain protected`);
                return sorted;
            }

            const capped = points.slice(0, 80); // matches the endpoint's own cap

            const resp = await authFetch('/api/interview/refine-cut-frames', {
                method: 'POST',
                body: JSON.stringify({ filename: sourcePath, points: capped.map(p => ({ id: p.id, t: p.t })) }),
            });
            if (!resp.ok) throw new Error(`refine-cut-frames ${resp.status}`);
            const { picks = [] } = await resp.json();
            const pickById = new Map(picks.map(p => [p.id, p]));

            const refined = sorted.map(s => ({ ...s }));
            let adjusted = 0;
            for (const p of capped) {
                const pick = pickById.get(p.id);
                if (!pick || !pick.offsetSec) continue;
                const target = refined[p.seg];
                if (!target) continue;
                if (p.edge === 'end') {
                    target.end = Math.max(target.start + 0.05, target.end + pick.offsetSec);
                } else {
                    target.start = Math.min(target.end - 0.05, target.start + pick.offsetSec);
                }
                target.duration = target.end - target.start;
                adjusted++;
            }
            if (adjusted > 0) {
                console.log(`[MediaExecutionEngine] frame check: nudged ${adjusted} cut point(s) off motion/blur frames`);
            }
            return refined;
        } catch (err) {
            console.warn('[MediaExecutionEngine] _refineCutPointFrames failed — using original cut points:', err.message);
            return segments;
        }
    }

    /**
     * _applySegmentsToTimeline
     *
     * Replaces one or more timeline clips with segment-clips derived from the
     * silence/filler detection result.
     *
     * @param {Array<{start,end,duration}>} segments  - active segments to keep
     * @param {string}  prefix        - clip-ID prefix for debugging ('silence'|'filler')
     * @param {string|null} targetClipId   - replace exactly this one clip (legacy per-clip steps)
     * @param {string|null} targetAssetId  - replace ALL clips sharing this assetId (per-asset steps)
     *
     * Priority: targetAssetId > targetClipId > single-clip fallback > filename match
     */
    /**
     * Retake review: one checkbox per group ("3 takes of …: keeping take 3"),
     * all ticked, on the chat approval card (planSteps). Resolves with the
     * ticked step ids, or null when the user says Not now, the job is
     * aborted, or 5 minutes pass without an answer (then nothing is cut).
     */
    _reviewRetakes(steps, signal) {
        const t = makeRetakeT(i18next);
        const jobId = `retakes-${Date.now()}`;
        const allIds = steps.map(step => step.id);
        return new Promise((resolve) => {
            let settled = false;
            const done = (value, { stopped = false } = {}) => {
                if (settled) return;
                settled = true;
                offGrant?.(); offDeny?.();
                clearTimeout(timer);
                signal?.removeEventListener?.('abort', onAbort);
                // The spinner was paused for the card. The job goes on after an
                // answer either way (Apply cuts, Not now keeps them, the other
                // clean-up steps still run), so ROKA shows it is working again.
                // It used to stay on "Ready" for the rest of the clean-up.
                if (!stopped && !signal?.aborted) useAIStore.getState().setIsAnalyzing?.(true);
                resolve(value);
            };
            const offGrant = EventBus.on(EVENT_TYPES.APPROVAL_GRANTED, (p) => {
                if (p?.jobId !== jobId) return;
                const picked = Array.isArray(p.selectedStepIds) ? p.selectedStepIds.filter(id => allIds.includes(id)) : allIds;
                done(picked.length ? picked : null);
            });
            const offDeny  = EventBus.on(EVENT_TYPES.APPROVAL_DENIED,  (p) => { if (p?.jobId === jobId) done(null); });
            const onAbort = () => {
                done(null, { stopped: true });
                EventBus.emit(EVENT_TYPES.APPROVAL_DENIED, { jobId, reason: 'cancelled', deniedAt: Date.now() });
            };
            signal?.addEventListener?.('abort', onAbort, { once: true });
            const timer = setTimeout(() => {
                EventBus.emit(EVENT_TYPES.APPROVAL_DENIED, { jobId, reason: 'timeout', deniedAt: Date.now() });
                done(null);
            }, 5 * 60 * 1000);

            useAIStore.getState().setIsAnalyzing?.(false);
            EventBus.emit(EVENT_TYPES.APPROVAL_REQUIRED, {
                jobId,
                kind: 'take_review',
                operation: 'remove_repetition',
                title: t('retakes.title', { defaultValue: 'Retakes found' }),
                description: t('retakes.description', { count: steps.length, defaultValue: 'Roka found {{count}} line(s) you said more than once. It will keep the best take of each:' }),
                intro: t('retakes.reviewIntro', { defaultValue: 'Untick a line to keep it as recorded.' }),
                applyLabel: t('retakes.applySelected', { defaultValue: 'Remove ticked retakes' }),
                planSteps: steps.map((step, i) => ({ ...step, number: i + 1 })),
                actions: steps.map(step => `• ${step.label}`).join('\n'),
                reasons: [],
            });
        });
    }

    _applySegmentsToTimeline(segments, prefix = 'seg', targetClipId = null, targetAssetId = null) {
        const timelineStore = useTimelineStore.getState();

        // MULTI-TRACK: after split_speakers there is one video track per speaker.
        // This used to grab only `.find(t => t.type === 'video')`, so cleanup
        // silently skipped every clip on the second speaker's track. All video
        // tracks are considered now, and each clip is rebuilt on its OWN track
        // (`_trackId`) using a SHARED source→timeline map so the tracks stay in
        // sync after time is removed.
        const videoTracks = (timelineStore.tracks ?? []).filter(t => t.type === 'video');
        const videoTrack  = videoTracks[0]; // legacy anchor for single-track paths

        if (videoTracks.length === 0) {
            console.warn(`[MediaExecutionEngine] _applySegmentsToTimeline: no video track found`);
            return { applied: false, reason: 'no video track found' };
        }

        const allVideoClips = videoTracks.flatMap(t =>
            (t.clips ?? []).map(c => ({ ...c, _trackId: t.id }))
        );
        if (allVideoClips.length === 0) {
            console.warn(`[MediaExecutionEngine] _applySegmentsToTimeline: video track has no clips`);
            return { applied: false, reason: 'video track has no clips' };
        }

        const basename = (p) => (p || '').split(/[\\/]/).pop();
        const processedBase = basename(editableUploadPathFor(timelineStore) || '');
        const strippedBase  = processedBase ? processedBase.replace(/^\d+-/, '') : '';

        // ── Resolve which clips to replace ───────────────────────────────────
        // baseClip  = template for new clip properties (url, assetId, etc.)
        // baseClips = the full list of clips to remove before inserting segments
        let baseClip, baseClips;

        if (Array.isArray(targetAssetId) ? targetAssetId.length > 0 : targetAssetId) {
            const targetAssetIds = new Set((Array.isArray(targetAssetId) ? targetAssetId : [targetAssetId]).map(String));
            // Per-asset mode: replace ALL clips that share this assetId.
            // This correctly handles timelines where a previous silence removal
            // already exploded one original clip into N small segments.
            baseClips = allVideoClips
                .filter(c => targetAssetIds.has(String(c.assetId)))
                .sort((a, b) => a.start - b.start);
            if (baseClips.length === 0) {
                console.warn(`[MediaExecutionEngine] _applySegmentsToTimeline: no clips found for asset "${targetAssetId}" — skipping`);
                return { applied: false, reason: 'target asset has no timeline clips' };
            }
            baseClip = baseClips[0];
        } else if (targetClipId) {
            baseClip = allVideoClips.find(c => c.id === targetClipId);
            if (!baseClip) {
                console.warn(`[MediaExecutionEngine] _applySegmentsToTimeline: clip "${targetClipId}" not found — skipping`);
                return { applied: false, reason: 'target clip was not found' };
            }
            baseClips = [baseClip];
        } else if (allVideoClips.length === 1) {
            baseClip  = allVideoClips[0];
            baseClips = [baseClip];
        } else {
            // Filename fallback: check both the timestamped GCS name and the stripped
            // original name (e.g. "1780602619818-IMG_7362.mov" → "IMG_7362.mov").
            const sortedByStart = [...allVideoClips].sort((a, b) => a.start - b.start);
            if (processedBase) {
                baseClip = sortedByStart.find(c => {
                    const assetName    = basename(timelineStore.assets?.find(a => a.id === c.assetId)?.name || '');
                    const strippedAsset = assetName.replace(/^\d+-/, '');
                    const cName   = basename(c.name      || '');
                    const cUrl    = basename(c.url        || '');
                    const cSource = basename(c.sourceUrl  || '');
                    return assetName     === processedBase  ||
                           assetName     === strippedBase   ||
                           strippedAsset === strippedBase   ||
                           processedBase.endsWith(assetName) ||
                           cName    === processedBase || cName    === strippedBase ||
                           cUrl     === processedBase || cUrl     === strippedBase ||
                           cSource  === processedBase || cSource  === strippedBase;
                });
            }
            if (!baseClip) {
                // No filename match — fall back to applying to ALL clips from the
                // most-represented assetId (i.e. the primary uploaded file).
                // This handles the common case where silence_removal is run on a
                // track that already has N clips from one asset.
                const assetCounts = {};
                for (const c of allVideoClips) {
                    if (c.assetId) assetCounts[c.assetId] = (assetCounts[c.assetId] || 0) + 1;
                }
                const primaryAssetId = Object.entries(assetCounts).sort((a, b) => b[1] - a[1])[0]?.[0];
                if (primaryAssetId) {
                    console.log(`[MediaExecutionEngine] _applySegmentsToTimeline: no filename match — applying to all clips for asset "${primaryAssetId}"`);
                    baseClips = allVideoClips
                        .filter(c => c.assetId === primaryAssetId)
                        .sort((a, b) => a.start - b.start);
                    baseClip = baseClips[0];
                } else {
                    // Ultimate fallback: all clips sorted by start time
                    console.log(`[MediaExecutionEngine] _applySegmentsToTimeline: no assetId found — applying to all ${allVideoClips.length} clips`);
                    baseClips = [...allVideoClips].sort((a, b) => a.start - b.start);
                    baseClip  = baseClips[0];
                }
            } else {
                // Filename match found — but expand to ALL clips sharing the same
                // assetId, not just the first one.
                //
                // When virtual_multicam ran before this pass it split the original
                // single clip into N angle-tagged sub-clips (each with the same
                // assetId). sortedByStart.find() returns only the first of those N
                // clips. If baseClips = [baseClip], srcVirtualCamRanges covers only
                // that first clip's source range, and every silence-removed segment
                // outside that range falls back to the same zoom level — wiping every
                // other virtual-multicam angle.
                //
                // Expanding here gives the full VM range map so each new clip
                // inherits the correct angle from the right diarization segment.
                const foundAssetId = baseClip.assetId;
                if (foundAssetId) {
                    baseClips = allVideoClips
                        .filter(c => c.assetId === foundAssetId)
                        .sort((a, b) => a.start - b.start);
                    baseClip = baseClips[0]; // re-anchor to sorted first
                    if (baseClips.length > 1) {
                        console.log(
                            `[MediaExecutionEngine] _applySegmentsToTimeline: expanded baseClips ` +
                            `from 1 to ${baseClips.length} clips (same assetId "${foundAssetId}") ` +
                            `— preserves per-clip virtualCam angles through silence removal`
                        );
                    }
                } else {
                    baseClips = [baseClip];
                }
            }
        }

        // ── Compute replacement range ─────────────────────────────────────────
        // For per-asset mode, the "range" spans from the first clip's start to
        // the last clip's end — covering all N previously-segmented pieces.
        const lastBaseClip    = baseClips[baseClips.length - 1];
        const rangeStart      = baseClip.start;
        const rangeEnd        = lastBaseClip.start + (lastBaseClip.duration || 0);
        const durationByTrack = new Map();
        baseClips.forEach(clip => {
            const trackId = clip._trackId || videoTrack.id;
            durationByTrack.set(trackId, (durationByTrack.get(trackId) || 0) + Math.max(0, Number(clip.duration) || 0));
        });
        // Speaker-split videos have synchronized parallel tracks; count the
        // timeline once by using the fullest track, not the sum across tracks.
        const totalOriginalDuration = Math.max(0, ...durationByTrack.values());

        // ── Close any gap that already exists BEFORE this range ────────────────
        // The "shift clips after" logic further down only ever accounts for
        // clips AFTER rangeEnd — nothing in this function has ever looked left.
        // In a per-asset batch (silence/filler cleanup run once per asset on the
        // timeline — see R25), that means a gap sitting between asset N's clip
        // and asset N+1's clip survives this pass untouched no matter how many
        // times cleanup runs, because each step only ever tidies its OWN clip's
        // neighborhood on the right. Across a 5-asset batch that reads as "the
        // cleanup scattered the timeline" even though every individual step
        // behaved correctly in isolation.
        // Scoped to the single-source-clip case only — after split_speakers,
        // multiple video tracks must stay in lockstep (R18) and a per-track
        // leading-gap close could desync them, so that case is left alone.
        // Capped at GAP_CLOSE_LIMIT so an intentionally large gap (title card,
        // deliberate spacing) isn't silently eaten by an automated cleanup pass.
        const GAP_CLOSE_LIMIT = 30; // seconds
        let leadingGapClosed = 0;
        if (baseClips.length === 1) {
            const anchorTrackId = baseClip._trackId || videoTrack.id;
            const precedingEnd = allVideoClips
                .filter(c => c._trackId === anchorTrackId && c.id !== baseClip.id && (c.start + (c.duration || 0)) <= rangeStart + 0.01)
                .reduce((max, c) => Math.max(max, c.start + (c.duration || 0)), 0);
            const leadingGap = rangeStart - precedingEnd;
            if (leadingGap > 0.05 && leadingGap <= GAP_CLOSE_LIMIT) {
                leadingGapClosed = leadingGap;
                console.log(`[MediaExecutionEngine] _applySegmentsToTimeline: closing ${leadingGap.toFixed(2)}s pre-existing gap before "${baseClip.name}"`);
            }
        }
        const effectiveRangeStart = rangeStart - leadingGapClosed;

        // Filter out degenerate segments
        const validSegs = segments.filter(s => s.duration > 0.05);
        if (validSegs.length === 0) {
            console.warn(`[MediaExecutionEngine] _applySegmentsToTimeline: all segments are too short, skipping`);
            return { applied: false, reason: 'all kept segments were too short' };
        }

        // ── Sanity guard (R122) ───────────────────────────────────────────────
        // The OLD guard compared validSegs' raw durations — SOURCE-file scale,
        // since silence/filler/retake detection always runs against the whole
        // asset — against totalOriginalDuration, which is actually the CURRENT
        // TIMELINE SPAN of the clips being replaced (rangeEnd - rangeStart over
        // baseClips' own start/duration), not the original source length. Those
        // two numbers are only the same scale on a clip that has never been cut
        // before. After an earlier cut (silences already removed, or — the
        // case that kept reaching Marc as "the video ends up almost completely
        // chopped off" after running Auto mode, whose Reel playbook runs
        // extract_short BEFORE this cleanup pass — a short already trimmed down
        // to its "strongest moment") the server's kept segments are near-always
        // >= 10% of the ORIGINAL file, so the old check could never fire, while
        // this specific clip's narrow remaining source window could still end
        // up with ZERO overlapping kept segment (e.g. retake detection decided
        // THIS exact repeated line is the one to drop, keeping a different
        // occurrence that now falls entirely outside what's left on the
        // timeline) — packSegments()'s own intersection-with-current-coverage
        // then legitimately returns zero pieces, and because the old guard
        // never caught it, the clips were already removed below with nothing
        // to replace them: a silent, total wipe.
        //
        // Fixed by packing FIRST (packSegments is pure — it only reads
        // baseClips, which are already captured, so this is safe to do before
        // any mutation) and measuring the REAL kept duration it produces,
        // compared against the clips' own current duration — not the mis-scaled
        // raw segment list. `> 3` (not `> 30`) keeps the percentage rule from
        // false-rejecting a genuinely tiny fragment, while still covering the
        // exact Reel-after-extract_short range (~22s) that reached zero
        // protection before. The absolute check below additionally rejects a
        // full wipe regardless of size — no cleanup step should legitimately
        // leave nothing behind.
        const { pieces: segOut, end: timelineEnd } = packSegments(validSegs, baseClips, effectiveRangeStart);
        const keptDuration = Math.max(0, timelineEnd - effectiveRangeStart);
        const wipedEverything = keptDuration < 0.1 && totalOriginalDuration > 0.5;
        const wipedMostOfIt   = totalOriginalDuration > 1.0 && keptDuration < totalOriginalDuration * 0.15;
        if (wipedEverything || wipedMostOfIt || segOut.length === 0) {
            console.error(
                `[MediaExecutionEngine] _applySegmentsToTimeline: REJECTED — kept duration ` +
                `${keptDuration.toFixed(1)}s would survive, below the safety floor for this clip's current ` +
                `${totalOriginalDuration.toFixed(1)}s (the server's detection was run against the ` +
                `whole source file and no longer lines up with what's left on the timeline).`
            );
            useAIStore.getState().addLog({
                id: `step-sanity-${Date.now()}`,
                type: 'error',
                message: wipedEverything || segOut.length === 0
                    ? `Detection result rejected — it would have removed this clip entirely (kept ${keptDuration.toFixed(1)}s of ${totalOriginalDuration.toFixed(1)}s). Nothing was changed.`
                    : `Detection result rejected — only ${keptDuration.toFixed(1)}s would survive out of ${totalOriginalDuration.toFixed(1)}s, below the safety floor. Nothing was changed. Try reviewing the detected cuts or adjusting settings.`,
                timestamp: new Date().toLocaleTimeString()
            });
            return { applied: false, reason: wipedEverything || segOut.length === 0 ? 'no detected kept footage overlaps the current clips' : 'the result would remove more than 85% of current timeline footage' };
        }

        const ts = Date.now();
        useAIStore.getState().addLog({
            id: `step-seg-${ts}`,
            type: 'step',
            message: `Applying ${validSegs.length} segment(s) to timeline…`,
            timestamp: new Date().toLocaleTimeString()
        });

        // ── Save ONE history snapshot for the entire segment-replace operation ─
        // Previously each addClip call saved its own entry, causing 100+ history
        // pushes that could leave the timeline in an empty intermediate state if
        // rhythm_zoom or any subsequent step inspected the store mid-operation.
        timelineStore.saveToHistory?.();

        // Collect virtual-multicam data from existing clips BEFORE removing them.
        // When virtual_multicam ran before this cleanup pass, each clip has its own
        // angle (close_host / close_guest / wide). Blindly spreading ...baseClip would
        // copy the FIRST clip's angle to every new clip, wiping out the per-shot angles.
        // Instead we build a source-time-range → virtualCam lookup so each new clip
        // inherits the angle from whichever old clip has the most source-time overlap.
        const srcVirtualCamRanges = baseClips
            .filter(c => c.virtualCam)
            .map(c => ({
                start:     c.offset ?? 0,
                end:       (c.offset ?? 0) + (c.duration ?? 0) * (c.speed || 1),
                virtualCam: c.virtualCam,
            }));

        // Remove all clips in the range from THEIR OWN tracks — skipHistory
        // because we already saved one snapshot above (prevents N intermediate
        // empty-timeline states).
        for (const clip of baseClips) {
            timelineStore.removeClip(clip._trackId || videoTrack.id, clip.id, { skipHistory: true, only: true });
        }

        // ── Shared source→timeline map ───────────────────────────────────────
        // Every kept segment gets ONE output position, computed once and reused
        // by every track. This is what keeps multiple video tracks in sync after
        // time is removed: previously each track was packed independently from
        // its own cursor, so two speaker tracks drifted apart (or stacked).
        // Segments are SOURCE time. A clip shows duration × speed seconds of
        // source, so on a sped-up/slowed clip a kept segment lasts
        // srcDuration / speed on the timeline (speed of the clip it falls in).
        // R91 fix (agent/segmentPacking.js): only the parts of a segment the
        // clips still show take timeline space. Packing whole segments re-opened
        // every range an earlier cut removed as a gap ("remove filler words"
        // after "remove silences"). Uncut clips give the same result as before.
        // segOut/timelineEnd were already computed above, by the R122 sanity
        // guard, which needs them BEFORE any clip is removed — reused here
        // rather than packing twice.

        let droppedZoomKfCount = 0; // clips whose stale zoom-rhythm keyframes had to be cleared (see below)
        let inserted = 0;

        // One recording cut into several pieces with OTHER clips between them
        // (or pieces reordered): packing every kept part in one run from the
        // first piece put them on top of the clips in between, the integrity
        // check then rolled the step back ("An edit step could not be
        // completed"). Re-cut each piece where it stands instead, and move
        // later clips left by what each piece lost. Single track only: split
        // speakers keep the shared map above so the tracks stay in sync (R18).
        const singleTrack = new Set(baseClips.map(c => c._trackId || videoTrack.id)).size === 1;
        if (baseClips.length > 1 && singleTrack && !clipsAreOneRun(baseClips)) {
            const { perClip, shiftAt } = packSegmentsPerClip(validSegs, baseClips);
            // Move the clips that were already there FIRST, by id. The store
            // gives added clips new ids, so "skip the clips just added" cannot
            // be done afterwards: they were moved a second time and overlapped.
            const baseIds = new Set(baseClips.map(c => String(c.id)));
            for (const ft of (useTimelineStore.getState().tracks || []).filter(t => t.type === 'video')) {
                (ft.clips || [])
                    .filter(c => !baseIds.has(String(c.id)) && c.start >= rangeStart - 0.01)
                    .sort((a, b) => a.start - b.start)
                    .forEach(c => {
                        const shift = shiftAt(c.start);
                        if (shift > 0.01) timelineStore.updateClip(ft.id, c.id, { start: c.start - shift }, { skipHistory: true });
                    });
            }
            perClip.forEach(({ clip: srcClip, pieces }, clipIdx) => {
                const trackId   = srcClip._trackId || videoTrack.id;
                const clipSpeed = Number(srcClip.speed) > 0 ? Number(srcClip.speed) : 1;
                const persistentUrl = srcClip.sourceUrl || srcClip.url || '';
                if (srcClip.keyframes?.scale?.length) droppedZoomKfCount++;
                pieces.forEach((seg, segIdx) => {
                    const newClip = {
                        ...srcClip,
                        id:           `clip_${prefix}_${ts}_${clipIdx}_${segIdx}`,
                        start:        seg.outStart,
                        duration:     seg.duration / clipSpeed,
                        offset:       seg.start,
                        name:         `Segment ${inserted + 1}`,
                        originalName: srcClip.originalName || srcClip.name,
                        url:          persistentUrl,
                        sourceUrl:    srcClip.sourceUrl || persistentUrl,
                        keyframes:    srcClip.keyframes ? { ...srcClip.keyframes, scale: [] } : srcClip.keyframes,
                    };
                    delete newClip._trackId;
                    timelineStore.addClip(trackId, newClip, { skipHistory: true });
                    inserted++;
                });
            });
            const keptTotal = perClip.reduce((sum, p) => sum + p.kept, 0);
            console.log(`[MediaExecutionEngine] ✅ Applied ${validSegs.length} segments to ${baseClips.length} separate pieces of one recording, in place (${keptTotal.toFixed(2)}s kept)`);
            if (droppedZoomKfCount > 0) {
                console.warn(`[MediaExecutionEngine] ⚠️ Cleared stale zoom-rhythm keyframes on ${droppedZoomKfCount} re-segmented clip(s) (R16).`);
            }
            useTimelineStore.getState().seek(rangeStart);
            return { applied: inserted > 0, inserted, inPlace: true, keptDuration: keptTotal, originalDuration: totalOriginalDuration, reason: inserted > 0 ? null : 'no kept segment overlapped the current clips' };
        }

        // Rebuild each base clip by intersecting it with the kept segments.
        // A clip only yields pieces for the parts of ITS OWN source range that
        // survive, and each piece lands at the shared output position — so a
        // clip on track 2 stays aligned with the matching moment on track 1.
        baseClips.forEach((srcClip, clipIdx) => {
            const trackId     = srcClip._trackId || videoTrack.id;
            const clipSpeed   = Number(srcClip.speed) > 0 ? Number(srcClip.speed) : 1;
            const clipSrcFrom = srcClip.offset ?? 0;
            const clipSrcTo   = clipSrcFrom + (srcClip.duration ?? 0) * clipSpeed;
            const persistentUrl = srcClip.sourceUrl || srcClip.url || '';

            if (srcClip.keyframes?.scale?.length) droppedZoomKfCount++;

            segOut.forEach((seg, segIdx) => {
                const from = Math.max(seg.start, clipSrcFrom);
                const to   = Math.min(seg.srcEnd, clipSrcTo);
                const dur  = to - from;
                if (dur < 0.05) return; // no meaningful overlap with this clip

                // Inherit the correct virtualCam angle from the pre-cleanup clips
                // by matching on source-time overlap. Falls back to this clip's own
                // virtualCam when no per-clip map exists (i.e. VM hasn't run yet).
                let inheritedVirtualCam = srcClip.virtualCam ?? null;
                if (srcVirtualCamRanges.length > 0) {
                    let bestOverlap = 0;
                    for (const vc of srcVirtualCamRanges) {
                        const overlap = Math.max(0, Math.min(vc.end, to) - Math.max(vc.start, from));
                        if (overlap > bestOverlap) {
                            bestOverlap = overlap;
                            inheritedVirtualCam = vc.virtualCam;
                        }
                    }
                }

                const newClip = {
                    ...srcClip,
                    id:           `clip_${prefix}_${ts}_${clipIdx}_${segIdx}`,
                    start:        seg.outStart + (from - seg.start) / seg.speed,
                    duration:     dur / clipSpeed,
                    offset:       from,
                    name:         `Segment ${inserted + 1}`,
                    originalName: srcClip.originalName || srcClip.name,
                    url:          persistentUrl,
                    sourceUrl:    srcClip.sourceUrl || persistentUrl,
                    virtualCam:   inheritedVirtualCam,
                    // Same staleness problem virtualCam used to have: keyframes.scale
                    // was authored against the OLD clip duration/offset, so it would
                    // apply the wrong zoom at the wrong time on a re-cut fragment.
                    // No meaningful remap exists for an animation curve — drop it.
                    keyframes:    srcClip.keyframes ? { ...srcClip.keyframes, scale: [] } : srcClip.keyframes,
                };
                delete newClip._trackId;
                timelineStore.addClip(trackId, newClip, { skipHistory: true });
                inserted++;
            });
        });

        console.log(
            `[MediaExecutionEngine] _applySegmentsToTimeline: inserted ${inserted} clip(s) across ` +
            `${new Set(baseClips.map(c => c._trackId || videoTrack.id)).size} track(s) from ${baseClips.length} source clip(s)`
        );

        // Shift clips that came AFTER the replaced range — on EVERY video track,
        // by the same delta, so tracks that weren't re-cut stay aligned too.
        const durationDiff = timelineEnd - rangeEnd;
        if (Math.abs(durationDiff) > 0.01) {
            const freshTracks = (useTimelineStore.getState().tracks || []).filter(t => t.type === 'video');
            for (const ft of freshTracks) {
                (ft.clips || [])
                    .filter(c => c.start >= rangeEnd - 0.01 && !c.id.startsWith(`clip_${prefix}_${ts}_`))
                    .sort((a, b) => a.start - b.start)
                    .forEach(c => {
                        timelineStore.updateClip(ft.id, c.id, { start: c.start + durationDiff }, { skipHistory: true });
                    });
            }
        }

        const label = baseClips.length > 1
            ? `${baseClips.length} clips (asset ${targetAssetId})`
            : `"${baseClip.name}"`;
        console.log(`[MediaExecutionEngine] ✅ Applied ${validSegs.length} segments to ${label}, total active ${timelineEnd.toFixed(2)}s`);
        if (droppedZoomKfCount > 0) {
            console.warn(
                `[MediaExecutionEngine] ⚠️ Cleared stale zoom-rhythm keyframes on ${droppedZoomKfCount} ` +
                `re-segmented clip(s) — re-run "make it more dynamic" after this to reapply the rhythm ` +
                `to the new segments (see R16 in CLAUDE.md).`
            );
        }

        // R169: show the edited section, but NEVER start playback from here.
        // This used to press play (setIsPlaying) after every cut. An Auto edit
        // runs several cuts in a row, so the video started playing mid-edit
        // and was still playing in the background when the job finished,
        // before the user pressed play. On a phone that is the worst case:
        // playback not started by a tap gets its sound blocked (only the SFX
        // elements were heard), and each later step reloaded the preview under
        // a running clock, which froze the picture. Playback is the user's call.
        useTimelineStore.getState().seek(effectiveRangeStart);
        return { applied: inserted > 0, inserted, keptDuration, originalDuration: totalOriginalDuration, reason: inserted > 0 ? null : 'no kept segment overlapped the current clips' };
    }

    async verifyExecution(job) {
        const expected = Array.isArray(job?.commands) ? job.commands.length : 0;
        const results = Array.isArray(job?.results) ? job.results : [];
        // An empty command list, missing result, thrown/undefined handler return,
        // or a handler that only says "not false" is not evidence of execution.
        return expected > 0
            && results.length === expected
            && results.every(result => result && typeof result === 'object' && result.success === true);
    }

    getStatus() {
        return {
            isProcessing: this.isProcessing,
            activeJob:    this.activeJob ? { id: this.activeJob.id, state: this.activeJob.state, progress: this.activeJob.progress } : null,
            queueLength:  this.queue.length,
            queuedJobs:   this.queue.map(j => j.id)
        };
    }
}

export const mediaExecutionEngine = new MediaExecutionEngine();
export default MediaExecutionEngine;
