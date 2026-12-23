/**
 * StyleAutopilot.js (R91): Auto mode. Runs the picked editing style's
 * playbook (agent/EditingStyles.js) from start to finish, each step through
 * the normal pipeline (EditJobManager.processEditRequest), without the plan
 * approval dialog, all of it ONE undo step.
 *
 * A step that fails or needs a question answered is skipped and reported;
 * the rest still runs. Stop (cancelCurrentJob) aborts the step in progress
 * and the remaining ones. New prompts wait until the run ends
 * (WorkflowController), so they never fold into its undo step.
 */
import useTimelineStore from '../store/useTimelineStore.js';
import useAIStore from '../store/useAIStore.js';
import { editJobManager } from './EditJobManager.js';
import { buildAutopilotSteps, getEditingStyle, hasSingleAngleInterviewSource, inferEditingStyle } from './EditingStyles.js';
import { beginAutoRun, endAutoRun } from './autoRunContext.js';
import { decide } from './EditPolicy.js';
import { selectPrimaryNarrationAsset } from './PrimarySourceSelector.js';
import { authFetch } from '../utils/authFetch.js';
import { isReferenceAsset } from '../utils/assetRoles.js';

const STEP_LABEL = {
    captions: 'captions', transcript: 'transcript', short: 'best moment kept', vertical: 'vertical 9:16', request: 'your request', montage: 'visual montage', storyboard: 'motion storyboard', creative: 'ROKA creative direction', speaker_cards: 'speaker introduction cards', motion: 'semantic motion and sound', grade: 'color grade',
    silences: 'silences removed', fillers: 'filler words removed', audio: 'audio levelled',
    multicam: 'virtual camera angles', speaker_analysis: 'speaker detection',
    broll: 'b-roll placed',
    // Steps the policy adds because the playbook needed them first.
    prerequisite: 'groundwork',
};
const STYLE_NAME = { vlog: 'Vlog', talking_head: 'Talking head', interview: 'Interview', podcast: 'Podcast', reel: 'Reel' };

let stopRequested = false;
let running = false;
export function stopAutopilot() { stopRequested = true; }
/** True while an Auto run (and its undo group) is open. */
export function isAutopilotRunning() { return running; }

function requestText(value) {
    if (typeof value === 'string') return value.trim();
    if (!value || typeof value !== 'object') return '';
    for (const key of ['prompt', 'text', 'content', 'message', 'command', 'request']) {
        if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
    }
    return '';
}

function detectedSpeakerCount(state) {
    const speakers = new Set();
    const addSpeaker = value => {
        if (typeof value === 'string' && value.trim()) speakers.add(value.trim());
    };
    Object.keys(state?.speakerMap || {}).forEach(addSpeaker);
    for (const word of state?.captions || []) addSpeaker(word?.speaker);
    for (const words of Object.values(state?.transcripts || {})) {
        for (const word of Array.isArray(words) ? words : []) addSpeaker(word?.speaker);
    }
    for (const diarization of Object.values(state?.diarizationByAsset || {})) {
        for (const speaker of Array.isArray(diarization?.speakers) ? diarization.speakers : []) addSpeaker(speaker);
        for (const word of Array.isArray(diarization?.words) ? diarization.words : []) addSpeaker(word?.speaker);
    }
    return speakers.size;
}

function progress(message) {
    try {
        useAIStore.getState().addLog({ id: 'auto-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6), type: 'info', message, timestamp: new Date().toLocaleTimeString() });
    } catch (err) {
        console.error('[StyleAutopilot] log failed:', err);
    }
}

/**
 * @param {string} request what the user typed
 * @param {{styleId?: string, run?: Function}} [opts] run is injectable for tests
 * @returns {Promise<{success:boolean, operation:string, message:string, jobId:string|null, details?:object}>}
 */
export async function runAutopilot(request, opts = {}) {
    request = requestText(request);
    if (!request) {
        return { success: false, operation: 'auto_edit', message: 'I could not read the Auto edit request. Please send it again as text.' };
    }
    const store = useTimelineStore.getState();
    // A style named in the prompt is explicit creative direction. It should
    // reach the planner even when the style picker is unset or still points
    // at a previous project choice.
    const chosen = opts.styleId || inferEditingStyle(request) || store.editingStyle;
    const styleId = getEditingStyle(chosen) ? chosen : 'talking_head';
    if (chosen && getEditingStyle(chosen) && store.editingStyle !== chosen) {
        // The style is shared input for ROKA, scene planning and the short finisher. Keep them on the same inferred style
        // for this project instead of only decorating the prompt text.
        store.setEditingStyle?.(chosen);
    }
    const run = opts.run || ((p, runOptions = {}) => editJobManager.processEditRequest(p, { autoApprove: true, ...runOptions }));
    // store.captions holds the transcript words (filled by the background
    // transcription on upload), not caption clips: it is what Reel needs to
    // pick its moment. Caption clips are always (re)placed after the cuts.
    let visualClips = (store.tracks || []).filter(track => track.type === 'video').flatMap(track => track.clips || [])
        .filter(clip => ['video', 'image'].includes(clip.type));
    const visualAssets = (store.assets || []).filter(asset => {
        const type = String(asset.type || '').toLowerCase();
        return (type.startsWith('video') || type === 'image') && !asset.provider && !isReferenceAsset(asset);
    });

    // Mobile creation is narration-led when the user uploads video footage.
    // Do not turn every rush into a sequential base montage: establish one
    // primary source and leave the remaining assets in the bin, where the
    // contextual b-roll step can match them to the transcript.
    let primarySource = null;
    if (opts.sourceSelection === 'narration' && visualClips.length === 0) {
        const videos = visualAssets.filter(asset => String(asset.type || '').toLowerCase().startsWith('video'));
        if (videos.length > 0) {
            let profiles = [];
            if (videos.length > 1 && store.projectId) {
                try {
                    const response = await authFetch(`/api/brain/broll-profiles?projectId=${encodeURIComponent(store.projectId)}`);
                    if (response.ok) profiles = (await response.json())?.profiles || [];
                } catch (error) {
                    console.warn('[StyleAutopilot] Could not load source profiles; using upload order:', error.message);
                }
            }
            primarySource = selectPrimaryNarrationAsset(videos, profiles);
            if (primarySource.asset) {
                useTimelineStore.getState().addAssetToTimeline(primarySource.asset);
                visualClips = (useTimelineStore.getState().tracks || []).filter(track => track.type === 'video')
                    .flatMap(track => track.clips || []).filter(clip => ['video', 'image'].includes(clip.type));
                const sourceOnTimeline = visualClips.some(clip => clip.assetId === primarySource.asset.id);
                if (sourceOnTimeline) {
                    const primaryPath = primarySource.asset.gcsPath || primarySource.asset.originalPath || null;
                    if (primaryPath) useTimelineStore.getState().setUploadedFilePath?.(primaryPath);
                    const live = useTimelineStore.getState();
                    const transcriptBasename = value => String(value || '').split(/[\\/]/).pop();
                    const sourceName = transcriptBasename(primaryPath || primarySource.asset.name);
                    const transcriptKey = Object.keys(live.transcripts || {}).find(key =>
                        transcriptBasename(key) === sourceName
                    );
                    const sourceWords = transcriptKey && live.transcriptVerified?.[transcriptKey]
                        ? live.transcripts[transcriptKey]
                        : [];
                    // Never let an upload-order transcript annotate a different
                    // main source. If this source has no verified transcript yet,
                    // the normal Auto prerequisite will generate it.
                    live.setTimelineTranscript?.(sourceWords);
                    progress(primarySource.confidence === 'analysis'
                        ? `Mobile edit: ${primarySource.asset.name || 'Primary video'} selected as the narration source from media analysis; supporting footage stays available for contextual cutaways.`
                        : `Mobile edit: ${primarySource.asset.name || 'First uploaded video'} selected as the narration source. Other footage stays in the media bin for contextual cutaways.`);
                }
            }
        }
    }
    const hasTranscript = Array.isArray(useTimelineStore.getState().captions) && useTimelineStore.getState().captions.length > 0;
    const hasStyleReference = (store.assets || []).some(asset =>
        isReferenceAsset(asset) && ['video', 'image'].includes(String(asset.type || '').toLowerCase()))
        || /Reference media supplied by the user for guidance only/i.test(request);
    const explicitSilent = /\b(silent|without (?:speech|dialogue|voice)|no (?:speech|dialogue|voice)|without narration|sans (?:parole|voix|dialogue))\b/i.test(request);
    const imageOnlyProject = [...visualClips.map(clip => clip.type), ...visualAssets.map(asset => asset.type)].length > 0
        && [...visualClips.map(clip => clip.type), ...visualAssets.map(asset => asset.type)].every(type => type === 'image');
    const visualOnly = !hasTranscript && (explicitSilent || imageOnlyProject);
    const hasVideoSource = visualClips.some(clip => clip.type === 'video') || visualAssets.some(asset => String(asset.type || '').toLowerCase().startsWith('video'));
    // Virtual multicam is useful on a one-camera interview even when the asset
    // metadata was only partially hydrated. Resolve source identity from the
    // timeline clip IDs first, accepting an unknown asset record as a source;
    // the execution engine will report a real missing-media failure if it
    // cannot resolve it. Existing angle tags still prevent repeat splitting.
    const timelineVideoClips = visualClips.filter(clip => clip.type === 'video');
    const singleAngleInterview = hasSingleAngleInterviewSource(
        timelineVideoClips,
        (store.assets || []).filter(asset => !isReferenceAsset(asset)),
    );
    const hasBrandReference = /\b(brand|logo|reference|mood ?board|inspiration|style guide)\b/i.test(request)
        || visualAssets.some(asset => asset.type === 'image' && /\b(brand|logo|kit|reference|mood.?board|inspiration|style.?guide)\b/i.test(asset.name || ''));
    const videoOnly = /\b(video(?:s| clips?)? only|use only the video)\b/i.test(request)
        || (hasBrandReference && hasVideoSource);
    let steps = buildAutopilotSteps(styleId, request, {
        hasTranscript,
        hasVideoSource,
        visualOnly,
        videoOnly,
        hasStyleReference,
        singleAngleInterview,
        speakerCount: detectedSpeakerCount(useTimelineStore.getState()),
        // Set by the mobile flow from the outcome the user picked; desktop
        // Auto leaves it undefined and keeps its existing playbooks.
        shortTargetSeconds: opts.shortTargetSeconds,
    });
    const userDirection = String(opts.userDirection || '').trim();
    if (!visualClips.length && visualAssets.length && steps.length && steps[0].key !== 'montage') {
        const originalBrief = [request, userDirection].filter(Boolean).join('\n');
        const preserveInterviewRecording = ['interview', 'podcast'].includes(styleId);
        steps = [{
            key: 'montage',
            // Preserve the actual outcome request through source assembly.
            // The former generic first step caused ROKA to lose the story,
            // references, shot length, and cleanup instructions before it ever
            // chose which source moments belonged on the timeline.
            prompt: `Build an editable ${preserveInterviewRecording ? 'continuous interview/podcast edit' : 'montage'} from the uploaded ${videoOnly ? 'video clips only' : 'video and image assets'} as the first stage of this request. ${preserveInterviewRecording ? 'Treat the video files as parts of the same recording when they show the same interview. Keep each complete source file contiguous, in recording order, and preserve the original dialogue and source audio; do not interleave short snippets or reduce the interview to a highlight montage. Classify interview footage as main video, not overlays.' : hasStyleReference ? 'Use the analyzed reference edit map and the user brief to identify primary footage, overlays/cutaways, and matching source moments; map reference roles to uploaded assets, keep speaker audio present under overlays as the reference does, and sequence/trim in the reference’s broad rhythm. Captions must come from the source transcript; use unrelated reference text as style evidence only.' : "Use the user's brief to choose relevant source moments, sequence them, and trim each shot."} ${originalBrief.slice(0, 6000)}. Reference media is guidance only and must never be placed on the timeline.`,
        }, ...steps];
    }

    // ── Make the playbook state-aware (EditPolicy) ───────────────────────────
    //
    // buildAutopilotSteps() returns the same fixed list for a style every
    // time. On a fresh upload that list opens with work that CANNOT run yet:
    // "Clean up the video" and "Remove silences" both need word timings, so
    // the step failed and was reported as skipped while the user watched. And
    // re-running Auto re-ran everything, because nothing consulted what had
    // already been applied.
    //
    // The playbook is now treated as the INTENT. EditPolicy walks it against
    // the live project and returns the same steps with prerequisites inserted
    // where they are genuinely missing, already-finished work dropped, and the
    // caller's own prompt text preserved verbatim (polish_short reads its
    // platform out of that text, so rewriting it would retarget the edit).
    //
    // Deliberately conservative:
    //   - respectStyle is NOT set. The playbook already encodes the style, and
    //     a second veto here could drop a step the user explicitly asked for.
    //   - a blocked step is still RUN, exactly as it is today, so Auto can
    //     never do less than it used to because of a wrong precondition.
    //   - if refinement yields nothing, the original playbook runs untouched.
    const originalSteps = steps;
    let policySkipped = [];
    try {
        const decision = decide({
            goals: steps.map(step => step.prompt),
            state: useTimelineStore.getState(),
            skipSatisfied: true,
            // The playbook is already the selected style's concrete defaults.
            // Do not apply a second style veto to it; direct user requests are
            // also preserved by EditPolicy's default respectStyle=false.
            respectStyle: false,
        });

        if (decision.steps.length > 0) {
            // Carry each original step's `key` across so the progress UI keeps
            // its labels; a prompt the policy inserted has no original key.
            const keyByPrompt = new Map(steps.map(step => [step.prompt, step.key]));
            steps = decision.steps.map(st => ({
                key: keyByPrompt.get(st.prompt) || (st.inserted ? 'prerequisite' : 'request'),
                prompt: st.prompt,
            }));
            policySkipped = decision.skipped || [];

            if (decision.inserted.length > 0) {
                progress(`Auto: ${decision.inserted.join(', ')} needed first — added to the plan.`);
            }
            for (const skip of policySkipped) {
                progress(`Auto: skipping ${skip.id} — ${skip.reason}`);
            }
        }
    } catch (err) {
        // A planning fault must never block an Auto run: fall back to the
        // playbook exactly as it was before this layer existed.
        console.warn('[StyleAutopilot] EditPolicy refinement failed, using the raw playbook:', err);
        steps = originalSteps;
        policySkipped = [];
    }

    if (steps.length === 0) steps = originalSteps;

    // Mobile creation applies the user's additional direction after the
    // style-default plan so the user's explicit instruction remains a separate
    // operation and cannot be mistaken for a style default.
    if (userDirection) steps.push({ key: 'request', prompt: userDirection });

    try {
        opts.onPlan?.(steps.map((step, index) => ({
            index,
            label: STEP_LABEL[step.key] || step.key,
            prompt: step.prompt,
        })));
    } catch (err) {
        console.warn('[StyleAutopilot] progress plan callback failed:', err);
    }
    const intro = chosen && getEditingStyle(chosen) ? '' : 'No style picked, so Talking head was used. ';

    stopRequested = false;
    running = true;
    // Tags every gated request this run makes with one id, so the server bills
    // the run as a single AI operation instead of once per step. R148.
    beginAutoRun();
    const done = [];
    const skipped = [];
    const stepReports = [];
    let lastJobId = null;
    store.beginHistoryGroup();
    try {
        for (let i = 0; i < steps.length; i++) {
            if (stopRequested) {
                const remaining = steps.slice(i);
                skipped.push(...remaining.map(s => `${STEP_LABEL[s.key] || s.key} (stopped)`));
                stepReports.push(...remaining.map(s => ({ key: s.key, label: STEP_LABEL[s.key] || s.key, status: 'stopped' })));
                for (let stoppedIndex = i; stoppedIndex < steps.length; stoppedIndex++) {
                    try { opts.onStep?.({ index: stoppedIndex, state: 'failed', label: STEP_LABEL[steps[stoppedIndex].key] || steps[stoppedIndex].key, message: 'Stopped' }); } catch (err) { console.warn('[StyleAutopilot] progress callback failed:', err); }
                }
                break;
            }
            const step = steps[i];
            progress(`Auto ${i + 1}/${steps.length}: ${step.prompt}`);
            try { opts.onStep?.({ index: i, state: 'running', label: STEP_LABEL[step.key] || step.key }); } catch (err) { console.warn('[StyleAutopilot] progress callback failed:', err); }
            let res = null;
            try {
                const commandParameters = step.key === 'multicam'
                    ? { requireMultipleSpeakers: true }
                    : step.key === 'montage' && ['interview', 'podcast'].includes(styleId)
                        ? { preserveSourceOrder: true }
                        : undefined;
                res = await run(step.prompt, commandParameters ? { commandParameters } : undefined);
            } catch (err) {
                console.error('[StyleAutopilot] step failed:', step.key, err);
                res = { success: false, message: err.message };
            }
            if (res?.jobId) {
                lastJobId = res.jobId;
                editJobManager.autoApproveJobs?.delete(res.jobId);
            }
            if (res?.requiresClarification) {
                // Full auto: nobody answers questions mid-run. Drop that step.
                try { if (res.jobId) editJobManager.cancelJob(res.jobId); } catch (err) { console.error('[StyleAutopilot] cancel failed:', err); }
                const label = STEP_LABEL[step.key] || step.key;
                const reason = String(res.message || res.originalIntent?.reason || 'The edit planner needs more detail.')
                    .replace(/\s+/g, ' ')
                    .slice(0, 180);
                skipped.push(`${label} (needs clarification: ${reason})`);
                stepReports.push({ key: step.key, label, status: 'skipped', message: reason });
                try { opts.onStep?.({ index: i, state: 'failed', label, message: reason }); } catch (err) { console.warn('[StyleAutopilot] progress callback failed:', err); }
                if (step.key === 'montage') {
                    // Later style/edit steps depend on the source montage being
                    // on the timeline. Continuing after the source step asks
                    // unrelated clip-selection questions and reports a second
                    // failure that hides the real blocker.
                    for (let j = i + 1; j < steps.length; j++) {
                        const dependent = steps[j];
                        const dependentLabel = STEP_LABEL[dependent.key] || dependent.key;
                        const message = 'Waiting for the source montage to be created.';
                        skipped.push(`${dependentLabel} (blocked: source montage did not complete)`);
                        stepReports.push({ key: dependent.key, label: dependentLabel, status: 'blocked', message });
                        try { opts.onStep?.({ index: j, state: 'failed', label: dependentLabel, message }); } catch (err) { console.warn('[StyleAutopilot] progress callback failed:', err); }
                    }
                    break;
                }
                continue;
            }
            const label = STEP_LABEL[step.key] || step.key;
            if (res?.success) done.push(label);
            else skipped.push(`${label}${res?.message ? ` (${String(res.message).slice(0, 90)})` : ''}`);
            const sceneQualityWarning = step.key === 'finish' && res?.details?.visualQuality?.status === 'needs_review'
                ? (Array.isArray(res.details.visualQuality.reasons) ? res.details.visualQuality.reasons : []).join(' ')
                : '';
            if (sceneQualityWarning) skipped.push(`Scene composition needs review: ${sceneQualityWarning}`);
            const details = step.key === 'finish' && res?.details && typeof res.details === 'object'
                ? {
                    ...(Array.isArray(res.details.applied) ? { applied: res.details.applied.slice(0, 12) } : {}),
                    ...(res.details.platform ? { platform: String(res.details.platform).slice(0, 24) } : {}),
                    ...(Number.isFinite(Number(res.details.duration)) ? { duration: Number(res.details.duration) } : {}),
                    ...(res.details.sceneSource ? { sceneSource: String(res.details.sceneSource).slice(0, 40) } : {}),
                    ...(res.details.visualQuality && typeof res.details.visualQuality === 'object' ? { visualQuality: {
                        status: ['sampled_ok', 'needs_review'].includes(res.details.visualQuality.status) ? res.details.visualQuality.status : 'needs_review',
                        score: Number.isFinite(Number(res.details.visualQuality.score)) ? Number(res.details.visualQuality.score) : null,
                        bodyScenes: Number(res.details.visualQuality.bodyScenes) || 0,
                        targetBodyScenes: Number(res.details.visualQuality.targetBodyScenes) || 0,
                        longestGraphicFreeStretch: Number(res.details.visualQuality.longestGraphicFreeStretch) || 0,
                        reasons: (Array.isArray(res.details.visualQuality.reasons) ? res.details.visualQuality.reasons : []).slice(0, 5).map(value => String(value).slice(0, 180)),
                    } } : {}),
                    ...(Array.isArray(res.details.techniques) ? { techniques: res.details.techniques.slice(0, 8).map(x => String(x).slice(0, 60)) } : {}),
                    ...(res.details.quality?.checked ? { quality: {
                        checked: true,
                        repairs: (res.details.quality.repairs || []).slice(0, 20).map(item => ({ clipId: String(item.clipId || '').slice(0, 100), fromFontSize: item.fromFontSize, toFontSize: item.toFontSize, fromY: item.fromY, toY: item.toY, lines: item.lines })),
                        issues: (res.details.quality.issues || []).slice(0, 20).map(item => ({ clipId: String(item.clipId || '').slice(0, 100), code: String(item.code || '').slice(0, 40) })),
                        ...(res.details.quality.storyboard ? { storyboard: {
                            planned: Number(res.details.quality.storyboard.planned) || 0,
                            placed: Number(res.details.quality.storyboard.placed) || 0,
                            rejected: Number(res.details.quality.storyboard.rejected) || 0,
                        } } : {}),
                        ...(res.details.quality.captions ? { captions: {
                            checked: !!res.details.quality.captions.checked,
                            transcriptWords: Number(res.details.quality.captions.transcriptWords) || 0,
                            captionWords: Number(res.details.quality.captions.captionWords) || 0,
                            coverage: Number(res.details.quality.captions.coverage) || 0,
                            issues: (res.details.quality.captions.issues || []).slice(0, 20).map(item => ({ clipId: String(item.clipId || '').slice(0, 100), code: String(item.code || '').slice(0, 40) })),
                        } } : {}),
                    } } : {}),
                    ...(res.details.capabilities ? { capabilities: res.details.capabilities } : {}),
                    ...(res.details.style ? { style: res.details.style } : {}),
                }
                : null;
            stepReports.push({
                key: step.key,
                label,
                status: sceneQualityWarning ? 'needs_review' : res?.success ? 'complete' : 'skipped',
                ...(res?.message ? { message: String(res.message).slice(0, 240) } : {}),
                ...(details ? { details } : {}),
            });
            try {
                opts.onStep?.({
                    index: i,
                    state: res?.success ? 'done' : 'failed',
                    label,
                    message: res?.message || null,
                });
            } catch (err) {
                console.warn('[StyleAutopilot] progress callback failed:', err);
            }
            if (step.key === 'montage' && !res?.success) {
                for (let j = i + 1; j < steps.length; j++) {
                    const dependent = steps[j];
                    const dependentLabel = STEP_LABEL[dependent.key] || dependent.key;
                    const message = 'Waiting for the source montage to be created.';
                    skipped.push(`${dependentLabel} (blocked: source montage did not complete)`);
                    stepReports.push({ key: dependent.key, label: dependentLabel, status: 'blocked', message });
                    try { opts.onStep?.({ index: j, state: 'failed', label: dependentLabel, message }); } catch (err) { console.warn('[StyleAutopilot] progress callback failed:', err); }
                }
                break;
            }
        }
    } finally {
        useTimelineStore.getState().endHistoryGroup();
        running = false;
        endAutoRun();
    }

    const name = STYLE_NAME[styleId];
    const report = {
        id: `auto-${Date.now()}`,
        createdAt: new Date().toISOString(),
        styleId,
        request: String(request || '').slice(0, 240),
        status: done.length > 0 ? (skipped.length ? 'partial' : 'complete') : 'failed',
        steps: stepReports,
    };
    try {
        const current = useTimelineStore.getState();
        current.setAutoEditReports?.([...(current.autoEditReports || []), report]);
    } catch (err) {
        console.warn('[StyleAutopilot] Could not save the Auto edit report:', err.message);
    }
    if (done.length === 0) {
        // Everything already being done is not a failure — it is a no-op, and
        // saying "could not apply anything" for it would be wrong.
        if (skipped.length === 0 && policySkipped.length > 0) {
            return {
                success: true,
                operation: 'auto_edit',
                jobId: lastJobId,
                message: `${intro}Auto edit (${name}): everything in this playbook is already applied. Nothing to redo.`,
                details: { styleId, done: [], skipped: policySkipped, report },
            };
        }
        return {
            success: false,
            operation: 'auto_edit',
            jobId: lastJobId,
            message: `${intro}Auto edit (${name}) could not apply anything. Skipped: ${[...skipped, ...policySkipped.map(sk => sk.id)].join('; ')}.`,
            details: { styleId, done: [], skipped: [...skipped, ...policySkipped], report },
        };
    }
    // Work the policy dropped because it was already done is reported too:
    // "nothing to do" has to be legible, or a short Auto run looks broken.
    const alreadyDone = policySkipped.map(sk => `${sk.id} (${sk.reason})`);
    const skippedAll = [...skipped, ...alreadyDone];
    const skippedText = skippedAll.length ? ` Skipped: ${skippedAll.join('; ')}.` : '';

    // Option A: land paused at the beginning for user review (prevents conflicting with Revideo preview reload)
    const freshStore = useTimelineStore.getState();
    freshStore.seek(0);
    freshStore.setIsPlaying(false);

    return {
        success: true,
        operation: 'auto_edit',
        jobId: lastJobId,
        message: `${intro}Auto edit (${name}) done: ${done.join(', ')}. One undo reverts it.${skippedText}`,
        details: { styleId, done, skipped: skippedAll, report },
    };
}

export default { runAutopilot, stopAutopilot, isAutopilotRunning };
