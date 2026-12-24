/**
 * client/src/hooks/useBrain.js
 *
 * Hook that wraps the Editorial Brain API (/api/brain/*).
 *
 * Usage:
 *   const { sendCommand, analyzeProject, sendFeedback, getBinSummary,
 *           isProcessing, lastResponse, error } = useBrain();
 *
 * Rules:
 * - sendCommand() is fire-and-returns — does not block the existing
 *   WorkflowController pipeline running in ReasoningPanel.
 * - buildProjectState() reads from useTimelineStore.getState() directly
 *   (no React subscription) so it can be called from event handlers.
 * - On any network or parse error: sets `error`, never throws.
 */

import { ledgerForBrain } from '../agent/EditRecap.js'; // R92 round B
import {
    INITIAL_ASSET_ANALYSIS_WAIT_MS,
    LATE_ASSET_ANALYSIS_WAIT_MS,
    ASSET_ANALYSIS_POLL_MS,
    visualAnalysisAssetIds,
    fetchProjectAssetAnalysisStatuses,
    waitForAssetAnalysisStatus,
} from '../agent/assetAnalysisWait.js';
import { useState, useCallback, useRef } from 'react';
import useTimelineStore from '../store/useTimelineStore';
import { authFetch } from '../utils/authFetch';
import useAIStore from '../store/useAIStore.js';
import { isReferenceAsset } from '../utils/assetRoles.js';
import { uiLanguage } from '../utils/uiLanguage.js';
import { buildTimecodedTranscript, getProjectTimelineWords, sampleTranscriptAcrossTimeline } from '../brain/projectTranscript.js';

const fetchAssetAnalysisStatuses = fetchProjectAssetAnalysisStatuses;

/**
 * Build a lightweight project state snapshot from the current timeline store.
 * This is what gets sent to /api/brain/* as `projectState`.
 *
 * @returns {Object} projectState
 */
function buildProjectState() {
    const state = useTimelineStore.getState();

    const tracks      = state.tracks      || [];
    const assets      = state.assets      || [];
    const duration    = state.duration    || 0;
    const rawCaptions = state.captions    || []; // ASR transcript (word/segment array)
    const speakerMap  = state.speakerMap  || {}; // populated after split_speakers

    const clipCount = tracks.reduce((n, t) => n + (t.clips?.length || 0), 0);

    // ── Transcript ───────────────────────────────────────────────────────────
    // IMPORTANT: server/brain/ContextEngine.js reads `projectState.captions` as a
    // real array (it computes transcriptPreview, speaker count, and speaking pace
    // from it itself) — it does NOT read a pre-joined `transcriptPreview` string.
    // Sending anything else here is silently ignored server-side, which is what
    // made the Brain always think "no transcript" even when captions existed.
    //
    // Prefer diarized, speaker-labeled words (same source ContextGenerator.js
    // uses for the client-side agent after "split speakers") so the Brain and the
    // in-editor agent reason over the same transcript instead of two different
    // views of the project. Fall back to the raw ASR transcript otherwise.
    const timelineWords = getProjectTimelineWords(state);
    const timelineAssetIds = new Set(tracks
        .filter(track => track.type === 'video')
        .flatMap(track => track.clips || [])
        .map(clip => clip.assetId)
        .filter(Boolean));
    const diarizedWords = Object.entries(speakerMap)
        .flatMap(([spkId, s]) => (s.words || []).map(w => ({ ...w, speaker: s.label || spkId })))
        .sort((a, b) => (a.start || 0) - (b.start || 0));

    // The source transcript is mapped per asset and clip first. A global
    // speakerMap/raw captions list can describe only the last analyzed asset in
    // a multi-clip project, so use it only when no trustworthy mapped transcript
    // exists. Spread the bounded caption sample across the whole timeline.
    const completeCaptions = timelineWords.length > 0
        ? timelineWords
        : (timelineAssetIds.size > 1 ? [] : (diarizedWords.length > 0 ? diarizedWords : rawCaptions.map(c => ({
            text:  c.word || c.text || c.content || '',
            start: c.start || 0,
            end:   c.end   || 0,
        }))));
    const captionSample = sampleTranscriptAcrossTimeline(completeCaptions, 120, 10);
    const captions = captionSample;
    const timecodedTranscript = buildTimecodedTranscript(timelineWords, { duration });

    const hasCaptions = captions.length > 0 || tracks.some(t =>
        t.type === 'text' && (t.clips || []).length > 0
    );
    const hasMusicTrack = tracks.some(t =>
        t.type === 'audio' && (t.clips || []).some(c => c.assetId)
    );

    // ── Media bin ────────────────────────────────────────────────────────────
    // Same rule as captions above: ContextEngine.build() only reads
    // `projectState.mediaBin` (an array). It never reads `assetSummary`, so that
    // field name previously left totalAssets stuck at 0 server-side regardless
    // of how many assets were actually in the project.
    const mediaBin = assets.map(a => ({
        id:               a.id,
        name:             a.name || a.filename || '',
        type:             a.type || a.contentType || '',
        duration:         a.duration || a.sourceDuration || 0,
        originalDuration: a.duration || a.sourceDuration || 0,
        analysis_status:  a.analysis_status || null,
        // Preserve safety-critical roles even when the server-side intelligence
        // lookup is unavailable; the Brain must never treat a reference as an
        // editable source just because analysis is temporarily offline.
        is_reference:     isReferenceAsset(a),
        visualAnalysisRequested: a.visualAnalysisRequested !== false,
    }));

    // ── What has actually been done to this project ──────────────────────────
    // ContextEngine.build() reads `projectState.editHistory` and renders it into
    // the Editorial Brain prompt as "Edits applied: …". It was never sent, so the
    // Brain always reasoned as if the project were untouched and kept proposing
    // work the user had already completed. Send the real ledger, newest last.
    const editHistory = (state.editHistory || []).map(e => e.op).filter(Boolean);
    // R92: the same ledger with why and impact (agent/EditRecap.js), so the
    // Brain knows what each edit changed, not only its name.
    const editLedger = ledgerForBrain(state.editHistory || []);

    // Effect COVERAGE, not just booleans: "multicam on 3 of 40 clips" is a very
    // different situation from "multicam on all of them", and the Brain should be
    // able to tell the difference when deciding what to recommend next.
    const videoClips = tracks.filter(t => t.type === 'video').flatMap(t => t.clips || []);
    const effects = {
        totalVideoClips:  videoClips.length,
        multicamClips:    videoClips.filter(c => c.virtualCam).length,
        zoomRhythmClips:  videoClips.filter(c => c.keyframes?.scale?.length > 0).length,
        videoTrackCount:  tracks.filter(t => t.type === 'video').length,
        speakerCount:     Object.keys(speakerMap).length,
        analysedAssets:   Object.keys(state.diarizationByAsset || {}).length,
        hasColorGrade:    !!state.projectLUTId,
    };

    // Calculate pace and trim captions for wire payload:
    // Sending thousands of raw word objects inflates payload and server CPU prompt evaluation time.
    // The server only needs the preview words, speaker labels, total count, and end time.
    const totalWordCount = timelineWords.length || completeCaptions.length;
    const lastWord = completeCaptions[completeCaptions.length - 1];
    const totalSeconds = (lastWord?.end || 0);
    const calculatedSpeakingPace = totalSeconds > 0 ? Math.round((totalWordCount / totalSeconds) * 60) : null;
    const trimmedCaptions = captions;

    return {
        projectId:        state.projectId    || null,
        responseLanguage: uiLanguage(),
        platform:         state.platform     || null,
        // R91: the editing style picked under the chat box. The server derives
        // the platform from it (reel, podcast) and every brain reads it.
        editingStyle:     state.editingStyle || null,
        // Prompt mode and Auto mode have different planning semantics. Send the
        // selected mode explicitly so server-side advice can describe the same
        // workflow the client will actually run.
        editingMode:      state.editingMode === 'auto' ? 'auto' : 'normal',
        aspectRatio:      state.aspectRatio  || '16:9',
        duration,
        clipCount,
        hasCaptions,
        hasMusicTrack,
        mediaBin,
        captions:         trimmedCaptions,
        // Full-edit transcript evidence is compact, timecoded, and balanced
        // across the complete sequence. Brain can answer project-wide questions
        // and cite moments without inheriting the last clip's transcript only.
        timelineTranscript: timecodedTranscript,
        totalWordCount,
        speakingPace:     calculatedSpeakingPace,
        editHistory,
        editLedger,
        effects,
        projectLUTId:     state.projectLUTId || null,
        // Lightweight track summary for the brain's context engine
        tracks: tracks.map(t => ({
            id:        t.id,
            type:      t.type,
            clipCount: (t.clips || []).length,
        })),

        // ── The assembled CUT, in play order (Story Intelligence, R51) ───────
        // Everything else here describes the bin or aggregate counts. The story
        // map needs the SEQUENCE: which clip plays when, and what is said in it.
        // Per-clip transcript is sliced from words mapped to timeline time. This
        // keeps each separated interview file attached to its own words and
        // avoids comparing one clip's source offsets against another's words.
        cut: (() => {
            const words = timelineWords.length ? timelineWords : completeCaptions;
            return tracks
                .filter(t => t.type === 'video')
                .flatMap(t => (t.clips || []).map(c => ({ ...c, _trackId: t.id })))
                .sort((a, b) => (a.start ?? 0) - (b.start ?? 0))
                .map(c => {
                    const from = c.start ?? 0;
                    const to   = from + (c.duration ?? 0);
                    const said = words
                        .filter(w => (w.start ?? 0) >= from - 0.1 && (w.start ?? 0) < to + 0.1)
                        .map(w => w.word || w.text || '')
                        .join(' ')
                        .trim()
                        .slice(0, 300);
                    const asset = assets.find(a => a.id === c.assetId);
                    const textFallback = c.text || c.transcript || c.captionText || asset?.transcript_text || asset?.transcript || '';
                    return {
                        id:         c.id,
                        assetId:    c.assetId || null,
                        name:       asset?.name || c.name || null,
                        start:      c.start ?? 0,
                        duration:   c.duration ?? 0,
                        transcript: said || textFallback || '',
                    };
                });
        })(),
    };
}

/**
 * @returns {{
 *   sendCommand:     (rawInput: string, extraState?: Object) => Promise<Object|null>,
 *   analyzeProject:  (trigger?: string, extraState?: Object) => Promise<Object|null>,
 *   sendFeedback:    (suggestionType: string, accepted: boolean, sessionId?: string) => Promise<void>,
 *   getBinSummary:   (projectId: string) => Promise<Object|null>,
 *   isProcessing:    boolean,
 *   lastResponse:    Object|null,
 *   error:           string|null,
 *   buildProjectState: () => Object,
 * }}
 */
export function useBrain() {
    const [isProcessing, setIsProcessing] = useState(false);
    const [lastResponse, setLastResponse] = useState(null);
    const [error, setError]               = useState(null);
    // Every completed Brain response gets an identity independent of its text.
    // Analysis can legitimately return the same advisory twice; consumers still
    // need to surface the newer result after the old card was dismissed/replaced.
    const responseRevisionRef = useRef(0);

    // Track the last session ID returned by the brain for feedback correlation
    const sessionIdRef = useRef(null);

    // ── Stale-response guard for analyzeProject ──────────────────────────────
    // ReasoningPanel.jsx fires analyzeProject() from three independent
    // triggers — project_opened, asset_added (debounced 1.2-4s), and
    // edit_applied (no debounce at all, fires on every edit) — and any two of
    // them can have HTTP round-trips in flight at once (each is a GPT-4o call,
    // typically 1-5s+). Without tracking call order, `setLastResponse` below
    // applied whichever response happened to ARRIVE last, not whichever was
    // REQUESTED last — so an older analysis (e.g. one that started before a
    // proxy/vision job had finished) could resolve after a newer one and
    // silently overwrite it with stale, contradicting data. This is exactly
    // the reported "brain gives insights before and after the proxy is
    // generated... not matching" symptom, and it surfaces far more on mobile
    // because higher/more variable network latency widens the window for an
    // older request to finish after a newer one.
    const analyzeGenerationRef = useRef(0);
    const analysisRefreshesRef = useRef(new Set());
    const analyzeProjectRef = useRef(null);

    // ── sendCommand ───────────────────────────────────────────────────────────
    /**
     * Send a natural-language command to the brain. Returns the BrainOutput
     * or null on error.
     *
     * @param {string} rawInput
     * @param {Object} [extraState]  Additional fields merged into projectState
     */
    const sendCommand = useCallback(async (rawInput, extraState = {}) => {
        if (!rawInput?.trim()) return null;

        setError(null);

        try {
            const projectState = { ...buildProjectState(), ...extraState };

            // Guard: projectId is required by brainRoutes
            if (!projectState.projectId) {
                setIsProcessing(false);
                return null; // No project open yet — silently skip
            }

            const res = await authFetch('/api/brain/command', {
                method: 'POST',
                body: JSON.stringify({
                    rawInput,
                    trigger: 'user_typed',
                    projectState,
                }),
            });

            if (!res.ok) {
                const body = await res.json().catch(() => ({}));
                throw new Error(body.error || `Brain command failed (${res.status})`);
            }

            const brainOutput = await res.json();

            // Persist session ID for subsequent feedback calls
            sessionIdRef.current = brainOutput?.learning?.sessionId || null;

            setLastResponse({ ...brainOutput, responseRevision: ++responseRevisionRef.current });
            return brainOutput;

        } catch (err) {
            console.error('[useBrain] sendCommand error:', err.message);
            setError(err.message);
            return null;
        } finally {
            setIsProcessing(false);
        }
    }, []);

    // ── analyzeProject ────────────────────────────────────────────────────────
    /**
     * Analyze the current project for suggestions (advise mode — no execution).
     *
     * @param {string}  [trigger='project_opened']
     * @param {Object}  [extraState]
     */
    const analyzeProject = useCallback(async (
        trigger = 'project_opened',
        extraState = {}
    ) => {
        // Stamp this call's generation BEFORE the async work starts, so any
        // call that starts later (even from a different trigger) is always a
        // strictly higher number.
        const myGeneration = ++analyzeGenerationRef.current;

        setIsProcessing(true);
        setError(null);

        try {
            const projectState = { ...buildProjectState(), ...extraState };

            if (!projectState.projectId) {
                return null;
            }

            // Let the upload-time vision jobs finish before the first
            // project_opened/asset_added advisory. Proxy completion and
            // Gemini completion are independent, so only the persisted
            // analysis status is authoritative here.
            let timedOutAssetIds = [];
            if (trigger === 'project_opened' || trigger === 'asset_added') {
                const visualIds = visualAnalysisAssetIds(projectState.mediaBin);
                const waitResult = await waitForAssetAnalysisStatus(
                    visualIds,
                    ids => fetchAssetAnalysisStatuses(projectState.projectId, ids),
                    { timeoutMs: INITIAL_ASSET_ANALYSIS_WAIT_MS, intervalMs: ASSET_ANALYSIS_POLL_MS, retryOnError: true },
                );
            timedOutAssetIds = waitResult.pendingAssetIds;
            }

            // Keep the editor and prompt usable while we're only waiting for
            // upload-time analysis to settle; show the busy state for the Brain
            // request itself.
            setIsProcessing(true);
            const res = await authFetch('/api/brain/analyze', {
                method: 'POST',
                body: JSON.stringify({ projectState, trigger }),
            });

            if (!res.ok) {
                const body = await res.json().catch(() => ({}));
                throw new Error(body.error || `Brain analyze failed (${res.status})`);
            }

            const data = await res.json();

            // If a slow job outlived the initial bounded wait, use the
            // available context now and refresh exactly once after those jobs
            // settle. Never hold the editor or repeat on every status poll.
            if (timedOutAssetIds.length > 0) {
                const refreshKey = `${projectState.projectId}:${[...timedOutAssetIds].sort().join(',')}`;
                if (!analysisRefreshesRef.current.has(refreshKey)) {
                    analysisRefreshesRef.current.add(refreshKey);
                    void waitForAssetAnalysisStatus(
                        timedOutAssetIds,
                        ids => fetchAssetAnalysisStatuses(projectState.projectId, ids),
                        { timeoutMs: LATE_ASSET_ANALYSIS_WAIT_MS, intervalMs: ASSET_ANALYSIS_POLL_MS, retryOnError: true },
                    ).then(result => {
                        if (!result.settled || useTimelineStore.getState().projectId !== projectState.projectId) return;
                        // The second pass sees the same now-settled rows and
                        // therefore proceeds immediately without scheduling
                        // another refresh.
                        analyzeProjectRef.current?.('asset_analysis_ready');
                    }).finally(() => analysisRefreshesRef.current.delete(refreshKey));
                }
            }

            // A NEWER analyzeProject() call started while this one was still
            // in flight — that call's own resolution (whenever it lands)
            // reflects the project's current state better than this one does
            // by now. Skip the state write so its result can never clobber a
            // fresher one just by arriving later on the wire. Still RETURN
            // `data` unconditionally — callers like ReasoningPanel's
            // asset_added handler read the settled value directly (not
            // `lastResponse`) to decide whether the brain "spoke", and that
            // per-call bookkeeping is unaffected by whether this call was the
            // latest one.
            if (myGeneration === analyzeGenerationRef.current) {
                setLastResponse(prev => ({
                    ...(prev || {}),
                    responseRevision: ++responseRevisionRef.current,
                    response: {
                        ...(prev?.response || {}),
                        // Previously only `message` and `suggestions` were pulled off
                        // data.response — insight and warnings were silently dropped
                        // on every advisory call (project_opened/asset_added/
                        // edit_applied all go through this function), so BrainPanel's
                        // InsightCard and WarningBanner never had anything to render
                        // no matter what the Brain actually returned.
                        ...(data.response || {}),
                        suggestions: data.nextSuggestions || data.response?.suggestions || [],
                    },
                    // projectMap/storyMap are returned by /api/brain/analyze but were
                    // never carried into lastResponse — DirectorIntelligence.js needs
                    // the raw maps to derive proposals, so they have to survive here.
                    projectMap: data.projectMap ?? null,
                    storyMap:   data.storyMap   ?? null,
                    // R157 — the judge's scores for the suggestions above, as
                    // id → { confidence, why }, or null when no judgement was
                    // available. SuggestionEngine blends these into its own
                    // deterministic ranking; a null simply means it keeps it.
                    judgeVerdicts: data.judgeVerdicts ?? null,
                }));
                // Also published to useAIStore so the non-React consumers
                // (WorkflowController's next-action and prompt chips) pick it
                // up without threading it through the component tree.
                try { useAIStore.getState().setJudgeVerdicts?.(data.judgeVerdicts ?? null); }
                catch (err) { console.warn('[useBrain] could not publish judge verdicts:', err.message); }
            }
            return data;

        } catch (err) {
            console.error('[useBrain] analyzeProject error:', err.message);
            // Same staleness guard on the error path — an older call's
            // network hiccup shouldn't blank out `error` state after a newer
            // call already succeeded (or is still legitimately in flight).
            if (myGeneration === analyzeGenerationRef.current) {
                setError(err.message);
            }
            return null;
        } finally {
            setIsProcessing(false);
        }
    }, []);

    analyzeProjectRef.current = analyzeProject;

    // ── sendFeedback ──────────────────────────────────────────────────────────
    /**
     * Record accept/dismiss feedback on a suggestion chip.
     * Always resolves — never throws.
     *
     * @param {string}  suggestionType
     * @param {boolean} accepted
     * @param {string}  [sessionId]
     */
    const sendFeedback = useCallback(async (
        suggestionType,
        accepted,
        sessionId
    ) => {
        try {
            await authFetch('/api/brain/feedback', {
                method: 'POST',
                body: JSON.stringify({
                    suggestionType,
                    accepted,
                    sessionId: sessionId || sessionIdRef.current || 'unknown',
                }),
            });
        } catch (err) {
            // Best-effort — feedback loss is acceptable
            console.warn('[useBrain] sendFeedback error (non-fatal):', err.message);
        }
    }, []);

    // ── getBinSummary ─────────────────────────────────────────────────────────
    /**
     * Fetch a lightweight media bin summary (no AI calls, fast DB read).
     *
     * @param {string} projectId
     * @returns {Promise<Object|null>}
     */
    const getBinSummary = useCallback(async (projectId) => {
        if (!projectId) return null;

        try {
            const res = await authFetch(
                `/api/brain/bin-summary?projectId=${encodeURIComponent(projectId)}`
            );

            if (!res.ok) return null;
            return await res.json();

        } catch (err) {
            console.error('[useBrain] getBinSummary error:', err.message);
            return null;
        }
    }, []);

    return {
        sendCommand,
        analyzeProject,
        sendFeedback,
        getBinSummary,
        isProcessing,
        lastResponse,
        error,
        buildProjectState,
    };
}

export default useBrain;
