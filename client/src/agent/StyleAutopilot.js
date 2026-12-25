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
import { saveRokaUndoCheckpoint, clearRokaUndoCheckpoint } from './rokaUndoCheckpoint.js';
import { clearResumableJob } from './longFormJobMemory.js';
import useAIStore from '../store/useAIStore.js';
import { editJobManager } from './EditJobManager.js';
import { buildAutopilotSteps, getEditingStyle, hasSingleAngleInterviewSource, inferEditingStyle } from './EditingStyles.js';
import { beginAutoRun, endAutoRun } from './autoRunContext.js';
import { decide } from './EditPolicy.js';
import { selectPrimaryNarrationAsset } from './PrimarySourceSelector.js';
import { authFetch } from '../utils/authFetch.js';
import { isReferenceAsset } from '../utils/assetRoles.js';
import { reviewAndApplyColorGrade } from './visualColorGrade.js';
import { uiLanguage } from '../utils/uiLanguage.js';
import { timelineFacts, hasMeasuredTimelineChange } from './EditRecap.js';

const STYLE_NAME = { vlog: 'Vlog', talking_head: 'Talking head', interview: 'Interview', podcast: 'Podcast', reel: 'Reel' };
const STEP_LABELS = {
    captions: ['captions', 'sous-titres'], transcript: ['transcript', 'transcription'], short: ['best moment kept', 'meilleur passage conservé'], vertical: ['vertical 9:16', 'format vertical 9:16'], request: ['your request', 'votre demande'], montage: ['visual montage', 'séquence vidéo'], storyboard: ['motion storyboard', 'storyboard animé'], creative: ['ROKA creative direction', 'direction créative ROKA'], speaker_cards: ['speaker introduction cards', 'fiches de présentation des intervenants'], motion: ['motion and sound', 'animation et son'], grade: ['color grade', 'étalonnage des couleurs'], silences: ['silences removed', 'silences supprimés'], fillers: ['filler words removed', 'hésitations supprimées'], audio: ['audio levelled', 'niveaux audio ajustés'], multicam: ['virtual camera angles', 'angles de caméra virtuels'], speaker_analysis: ['speaker analysis', 'analyse des intervenants'], broll: ['B-roll added', 'plans de coupe ajoutés'], prerequisite: ['preparation', 'préparation'], cleanup: ['video cleanup', 'nettoyage de la vidéo'],
};
const STEP_ID_TO_KEY = { auto_captions: 'captions', long_form_edit: 'cleanup', silence_removal: 'silences', remove_filler_words: 'fillers', normalize_audio: 'audio', virtual_multicam: 'multicam', speaker_intro_cards: 'speaker_cards', apply_lut: 'grade', color_grade: 'grade', extract_short: 'short', set_aspect_ratio: 'vertical', polish_short: 'creative' };
const stepLabel = key => STEP_LABELS[STEP_ID_TO_KEY[key] || key]?.[uiLanguage() === 'fr' ? 1 : 0] || (uiLanguage() === 'fr' ? 'autre étape' : 'other step');
const styleName = id => uiLanguage() === 'fr' ? ({ vlog: 'vlog', talking_head: 'face caméra', interview: 'interview', podcast: 'podcast', reel: 'Reel' }[id] || 'vidéo') : (STYLE_NAME[id] || 'Video');
const isFrench = () => uiLanguage() === 'fr';
const policySkipLabel = skip => `${stepLabel(skip?.id)}${isFrench() ? ' (déjà effectué)' : ' (already applied)'}`;
function safeStepReason(message) {
    const text = String(message || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    if (uiLanguage() !== 'fr') {
        if (/no speaker cards|speaker names have been confirmed/i.test(text)) return 'Please confirm each speaker’s name before I add their introduction cards.';
        if (/blocked: source montage did not complete|waiting for the source montage/i.test(text)) return 'The main video edit was not created, so later steps could not run.';
        if (/timed out|exceeded.*time|after \d+ minutes?/i.test(text)) return 'This step took too long to finish.';
        if (/validation failed|could not verify|verification failed/i.test(text)) return 'I could not verify the result of this step.';
        if (/needs clarification|need.*details|more details/i.test(text)) return 'I need one more detail before I can finish this step.';
        if (/already applied|already done|nothing to redo/i.test(text)) return 'This step was already complete.';
        return text
            .replace(/\bapply_lut\b/gi, 'colour grade')
            .replace(/\basset[-_ ]?id\b/gi, 'media item')
            .replace(/\basset-[a-z0-9-]+\b/gi, 'media item')
            .replace(/\bASSISTANT\.EDITAPPLIED\b/gi, 'edit applied')
            .replace(/\bsource montage\b/gi, 'main video edit')
            .replace(/\b(?:auto_captions|long_form_edit|silence_removal|remove_filler_words|normalize_audio|virtual_multicam|speaker_intro_cards|color_grade|extract_short|set_aspect_ratio|polish_short)\b/gi, match => ({
                auto_captions: 'captions', long_form_edit: 'video cleanup', silence_removal: 'silence removal',
                remove_filler_words: 'filler removal', normalize_audio: 'audio levelling', virtual_multicam: 'camera switching',
                speaker_intro_cards: 'speaker introduction cards', color_grade: 'colour grade', extract_short: 'short creation',
                set_aspect_ratio: 'frame format', polish_short: 'short finishing',
            }[match.toLowerCase()] || 'editing step'));
    }
    if (/no speaker cards|speaker names have been confirmed/i.test(text)) return 'confirmez les noms des intervenants avant de créer leurs fiches';
    if (/blocked: source montage did not complete|waiting for the source montage/i.test(text)) return 'la séquence vidéo principale n’a pas été créée';
    if (/timed out|exceeded.*time|after \d+ minutes?/i.test(text)) return 'le délai de cette étape a été dépassé';
    if (/validation failed|could not verify|verification failed/i.test(text)) return 'le résultat n’a pas pu être vérifié';
    if (/needs clarification|need.*details|more details/i.test(text)) return 'ROKA a besoin d’une précision pour continuer';
    if (/already applied|already done|nothing to redo/i.test(text)) return 'cette étape était déjà effectuée';
    return 'cette étape n’a pas pu être appliquée';
}
const describeSkipped = (label, reason = '') => {
    const safeReason = safeStepReason(reason);
    return `${label}${safeReason ? ` (${safeReason})` : ''}`;
};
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

function isColorGradeRequest(value) {
    return /\b(?:color|colour)\s*[- ]?grade(?:d|ing)?\b|\bcolor\s*correct(?:ion)?\b|\bgrade\s+(?:this|the|my)\s+(?:video|footage|clip|project)\b/i.test(String(value || ''));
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
        return { success: false, operation: 'auto_edit', message: isFrench() ? 'Je n’ai pas compris la demande de montage automatique. Pouvez-vous la renvoyer en texte ?' : 'I could not read the Auto edit request. Please send it again as text.' };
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
                    const sourceDisplayName = primarySource.asset.name || (isFrench() ? 'Vidéo principale' : 'Primary video');
                    progress(isFrench()
                        ? `${sourceDisplayName} a été choisi comme source principale. Les autres vidéos restent disponibles pour des plans de coupe.`
                        : primarySource.confidence === 'analysis'
                            ? `Mobile edit: ${sourceDisplayName} selected as the narration source from media analysis; supporting footage stays available for contextual cutaways.`
                            : `Mobile edit: ${sourceDisplayName} selected as the narration source. Other footage stays in the media bin for contextual cutaways.`);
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

        // Carry each original step's `key` across so the progress UI keeps
        // its labels; a prompt the policy inserted has no original key.
        const keyByPrompt = new Map(steps.map(step => [step.prompt, step.key]));
        steps = (decision.steps || []).map(st => ({
            key: keyByPrompt.get(st.prompt) || (st.inserted ? 'prerequisite' : 'request'),
            prompt: st.prompt,
        }));
        policySkipped = decision.skipped || [];

        if (decision.inserted.length > 0) {
            progress(isFrench()
                ? `Étapes préalables ajoutées au plan : ${decision.inserted.map(stepLabel).join(', ')}.`
                : `Auto: ${decision.inserted.map(stepLabel).join(', ')} needed first — added to the plan.`);
        }
        for (const skip of policySkipped) {
            progress(isFrench()
                ? `${stepLabel(skip.id)} ignoré : cette étape est déjà effectuée.`
                : `Auto skipped ${stepLabel(skip.id)} because it is already complete.`);
        }
    } catch (err) {
        // A planning fault must never block an Auto run: fall back to the
        // playbook exactly as it was before this layer existed.
        console.warn('[StyleAutopilot] EditPolicy refinement failed, using the raw playbook:', err);
        steps = originalSteps;
        policySkipped = [];
    }

    // Mobile creation applies the user's additional direction after the
    // style-default plan so the user's explicit instruction remains a separate
    // operation and cannot be mistaken for a style default.
    if (userDirection) steps.push({ key: 'request', prompt: userDirection });

    try {
        opts.onPlan?.(steps.map((step, index) => ({
            index,
            label: stepLabel(step.key),
            // Progress UI needs a user-facing action label, not the internal
            // playbook prompt that is passed to the planner/executor.
            prompt: stepLabel(step.key),
        })));
    } catch (err) {
        console.warn('[StyleAutopilot] progress plan callback failed:', err);
    }
    const intro = chosen && getEditingStyle(chosen) ? '' : isFrench() ? 'Aucun style choisi : le style face caméra a été utilisé. ' : 'No style picked, so Talking head was used. ';

    stopRequested = false;
    running = true;
    // Tags every gated request this run makes with one id, so the server bills
    // the run as a single AI operation instead of once per step. R148.
    beginAutoRun();
    const done = [];
    const skipped = [];
    const stepReports = [];
    let lastJobId = null;
    const beforeAuto = useTimelineStore.getState();
    const historyBeforeAuto = beforeAuto.past;
    const checkpointProjectId = beforeAuto.projectId || 'local';
    const autoCheckpoint = {
        _timelineState: beforeAuto._timelineState,
        currentTime: beforeAuto.currentTime,
        activeClipId: beforeAuto.activeClipId,
        selectedClipIds: [...(beforeAuto.selectedClipIds || [])],
        aspectRatio: beforeAuto.aspectRatio,
        scenes: beforeAuto.scenes,
        editHistory: [...(beforeAuto.editHistory || [])],
        _extraState: { captions: beforeAuto.captions, duration: beforeAuto.duration },
    };
    if (!await saveRokaUndoCheckpoint(checkpointProjectId, autoCheckpoint)) {
        running = false;
        endAutoRun();
        return { success: false, message: isFrench() ? 'Le montage automatique n’a pas démarré, car l’état précédent n’a pas pu être sauvegardé pour la restauration.' : 'Auto did not start because its previous edit could not be saved for Restore.', report: {
            id: `auto-${Date.now()}`, createdAt: new Date().toISOString(), styleId,
            request: String(request || '').slice(0, 240), status: 'failed', steps: [],
        } };
    }
    store.beginHistoryGroup({ durableCheckpointProjectId: checkpointProjectId });
    try {
        for (let i = 0; i < steps.length; i++) {
            if (stopRequested) {
                const remaining = steps.slice(i);
                skipped.push(...remaining.map(s => describeSkipped(stepLabel(s.key), uiLanguage() === 'fr' ? 'arrêtée' : 'stopped')));
                stepReports.push(...remaining.map(s => ({ key: s.key, label: stepLabel(s.key), status: 'stopped' })));
                for (let stoppedIndex = i; stoppedIndex < steps.length; stoppedIndex++) {
                    try { opts.onStep?.({ index: stoppedIndex, state: 'failed', label: stepLabel(steps[stoppedIndex].key), message: uiLanguage() === 'fr' ? 'Arrêtée.' : 'Stopped.' }); } catch (err) { console.warn('[StyleAutopilot] progress callback failed:', err); }
                }
                break;
            }
            const step = steps[i];
            progress(uiLanguage() === 'fr' ? `Étape ${i + 1}/${steps.length} : ${stepLabel(step.key)}.` : `Step ${i + 1}/${steps.length}: ${stepLabel(step.key)}.`);
            try { opts.onStep?.({ index: i, state: 'running', label: stepLabel(step.key) }); } catch (err) { console.warn('[StyleAutopilot] progress callback failed:', err); }
            let res = null;
            try {
                const commandParameters = step.key === 'multicam'
                    ? { requireMultipleSpeakers: true }
                    : step.key === 'montage' && ['interview', 'podcast'].includes(styleId)
                        ? { preserveSourceOrder: true }
                        : undefined;
                const visualGrade = step.key === 'grade' || (step.key === 'request' && isColorGradeRequest(step.prompt));
                if (visualGrade) {
                    progress(isFrench() ? 'Analyse des images représentatives et choix d’un étalonnage adapté.' : 'Reviewing representative video frames and choosing a grade for the footage.');
                    res = await (opts.reviewAndApplyColorGrade || reviewAndApplyColorGrade)({
                        style: styleId,
                        direction: step.key === 'grade' ? `${step.prompt}\nUser direction: ${request}` : step.prompt,
                        signal: opts.signal,
                    });
                } else {
                    res = await run(step.prompt, commandParameters ? { commandParameters } : undefined);
                }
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
                const label = stepLabel(step.key);
                const reason = String(res.message || res.originalIntent?.reason || 'The edit planner needs more detail.')
                    .replace(/\s+/g, ' ')
                    .slice(0, 180);
                const displayReason = safeStepReason(reason) || reason;
                skipped.push(describeSkipped(label, isFrench() ? reason : `needs clarification: ${reason}`));
                stepReports.push({ key: step.key, label, status: 'skipped', message: displayReason });
                try { opts.onStep?.({ index: i, state: 'failed', label, message: displayReason }); } catch (err) { console.warn('[StyleAutopilot] progress callback failed:', err); }
                if (step.key === 'montage') {
                    // Later style/edit steps depend on the source montage being
                    // on the timeline. Continuing after the source step asks
                    // unrelated clip-selection questions and reports a second
                    // failure that hides the real blocker.
                    for (let j = i + 1; j < steps.length; j++) {
                        const dependent = steps[j];
                        const dependentLabel = stepLabel(dependent.key);
                        const message = uiLanguage() === 'fr' ? 'La séquence vidéo principale n’a pas été créée.' : 'Waiting for the source montage to be created.';
                        skipped.push(describeSkipped(dependentLabel, message));
                        stepReports.push({ key: dependent.key, label: dependentLabel, status: 'blocked', message });
                        try { opts.onStep?.({ index: j, state: 'failed', label: dependentLabel, message }); } catch (err) { console.warn('[StyleAutopilot] progress callback failed:', err); }
                    }
                    break;
                }
                continue;
            }
            const label = stepLabel(step.key);
            if (res?.success) done.push(label);
            else skipped.push(describeSkipped(label, res?.message ? String(res.message).slice(0, 90) : ''));
            const finishWarnings = [];
            if (step.key === 'finish' && res?.details?.visualQuality?.status === 'needs_review') {
                const reasons = Array.isArray(res.details.visualQuality.reasons) ? res.details.visualQuality.reasons : [];
                finishWarnings.push(reasons.join(' ') || (isFrench() ? 'La composition graphique doit être vérifiée.' : 'The graphic composition needs review.'));
            }
            if (step.key === 'finish' && res?.details?.cameraMotion?.generated > 0
                && res.details.cameraMotion.stored < res.details.cameraMotion.generated) {
                finishWarnings.push(isFrench() ? 'Certains mouvements de caméra n’ont pas été enregistrés.' : 'Some camera moves were not stored.');
            }
            if (step.key === 'finish' && res?.details?.motionGraphics?.generated > 0
                && res.details.motionGraphics.stored < res.details.motionGraphics.generated) {
                finishWarnings.push(isFrench() ? 'Certains graphismes n’ont pas été enregistrés.' : 'Some motion graphics were not stored.');
            }
            if (step.key === 'finish'
                && Number(res?.details?.capabilities?.soundEffects?.requested) > Number(res?.details?.capabilities?.soundEffects?.placed)) {
                finishWarnings.push(isFrench() ? 'Certains effets sonores n’ont pas été ajoutés.' : 'Some sound effects were not added.');
            }
            if (finishWarnings.length) skipped.push(`${label} (${finishWarnings.join(' ')})`);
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
                    ...(res.details.cameraMotion && typeof res.details.cameraMotion === 'object' ? { cameraMotion: {
                        generated: Number(res.details.cameraMotion.generated) || 0,
                        stored: Number(res.details.cameraMotion.stored) || 0,
                    } } : {}),
                    ...(res.details.motionGraphics && typeof res.details.motionGraphics === 'object' ? { motionGraphics: {
                        generated: Number(res.details.motionGraphics.generated) || 0,
                        stored: Number(res.details.motionGraphics.stored) || 0,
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
                status: finishWarnings.length ? 'needs_review' : res?.success ? 'complete' : 'skipped',
                    ...(res?.message ? { message: safeStepReason(res.message) || String(res.message).slice(0, 240) } : {}),
                ...(details ? { details } : {}),
            });
            try {
                opts.onStep?.({
                    index: i,
                    state: res?.success ? 'done' : 'failed',
                    label,
                    message: safeStepReason(res?.message) || res?.message || null,
                });
            } catch (err) {
                console.warn('[StyleAutopilot] progress callback failed:', err);
            }
            if (step.key === 'montage' && !res?.success) {
                for (let j = i + 1; j < steps.length; j++) {
                    const dependent = steps[j];
                    const dependentLabel = stepLabel(dependent.key);
                    const message = uiLanguage() === 'fr' ? 'La séquence vidéo principale n’a pas été créée.' : 'Waiting for the source montage to be created.';
                    skipped.push(describeSkipped(dependentLabel, message));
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

    const afterAuto = useTimelineStore.getState();
    const autoChanged = hasMeasuredTimelineChange(timelineFacts(beforeAuto), timelineFacts(afterAuto));
    if (!autoChanged) {
        // Auto may include preparatory steps that do not alter the timeline.
        // Do not turn their optimistic tool responses into an edit-success
        // card when the project itself remained unchanged.
        done.splice(0, done.length);
        const noChangeMessage = isFrench()
            ? 'Aucun changement mesurable n’a été appliqué à la timeline.'
            : 'No measurable change was applied to the timeline.';
        skipped.push(noChangeMessage);
        for (const step of stepReports) {
            if (step.status === 'complete') {
                step.status = 'skipped';
                step.message = noChangeMessage;
            }
        }
    }
    const autoUndoCommitted = afterAuto.past !== historyBeforeAuto
        && afterAuto.past?.at(-1)?._rokaDurableCheckpoint === true
        && String(afterAuto.past.at(-1)?._rokaCheckpointProjectId || '') === String(checkpointProjectId);

    const name = styleName(styleId);
    const report = {
        id: `auto-${Date.now()}`,
        createdAt: new Date().toISOString(),
        styleId,
        request: String(request || '').slice(0, 240),
        status: done.length > 0 ? (skipped.length ? 'partial' : 'complete') : 'failed',
        steps: stepReports,
    };
    if (report.status !== 'partial') clearResumableJob(checkpointProjectId);
    if (!autoUndoCommitted) clearRokaUndoCheckpoint(checkpointProjectId);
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
                success: false,
                noChange: true,
                operation: 'auto_edit',
                jobId: lastJobId,
                message: isFrench()
                    ? `${intro}Le montage ${name} est déjà à jour. Aucun nouveau changement n’a été appliqué.`
                    : `${intro}Auto edit (${name}) is already up to date. No new changes were applied.`,
                details: { styleId, done: [], skipped: policySkipped, report },
            };
        }
        return {
            success: false,
            operation: 'auto_edit',
            jobId: lastJobId,
            message: isFrench()
                ? `${intro}ROKA n’a appliqué aucune modification. Étapes non terminées : ${[...skipped, ...policySkipped.map(policySkipLabel)].join(' ; ')}.`
                : `${intro}Auto edit (${name}) could not apply anything. Skipped: ${[...skipped, ...policySkipped.map(policySkipLabel)].join('; ')}.`,
            details: { styleId, done: [], skipped: [...skipped, ...policySkipped], report },
        };
    }
    // Work the policy dropped because it was already done is reported too:
    // "nothing to do" has to be legible, or a short Auto run looks broken.
    const alreadyDone = policySkipped.map(policySkipLabel);
    const skippedAll = [...skipped, ...alreadyDone];
    const skippedText = skippedAll.length ? (isFrench() ? ` Étapes ignorées : ${skippedAll.join(' ; ')}.` : ` Skipped: ${skippedAll.join('; ')}.`) : '';

    // Option A: land paused at the beginning for user review (prevents conflicting with Revideo preview reload)
    const freshStore = useTimelineStore.getState();
    freshStore.seek(0);
    freshStore.setIsPlaying(false);

    return {
        success: true,
        operation: 'auto_edit',
        jobId: lastJobId,
        message: isFrench()
            ? `${intro}Montage ${name} terminé. Une seule annulation rétablit l’état précédent.${skippedText}`
            : `${intro}Auto edit (${name}) complete. One undo reverts it.${skippedText}`,
        details: { styleId, done, skipped: skippedAll, report },
    };
}

export default { runAutopilot, stopAutopilot, isAutopilotRunning };
