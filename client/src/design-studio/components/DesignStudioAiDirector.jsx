/**
 * client/src/design-studio/components/DesignStudioAiDirector.jsx
 *
 * Premium Glassmorphic AI Copilot Dock:
 * - Frosted blur with subtle cyan (#00E5FF) accent glow
 * - Conversation stream with smooth message bubbles
 * - Contextual quick-action recommendation pills
 * - Premium command input bar with animated submit button
 * - Seamless expand / minimize floating capsule
 *
 * Strictly zero emojis.
 */

import React, { useEffect, useRef, useState } from 'react';
import { ArrowUp, ChevronDown, Loader2, Square } from 'lucide-react';
import { executeDesignCommand } from '../../agent/DesignStudioCommandRegistry.js';
import { authFetch } from '../../utils/authFetch.js';
import { STARTER_COMPONENTS } from '../designSystem.js';
import { withoutQuoted } from '../quotedText.js';
import { wantsAllSlides, isShortCommand, asksForVideoFrame } from '../briefConstraints.js';
import { buildChecklist, mergeModelItems } from '../designChecklist.js';
import { verificationRecord } from '../designChecks.js';
import { loadFontsForLayers } from '../textWrap.js';
import { LoopStopped } from '../designLoop.js';
import { ActError, newDesignRunId, requestPolicy, runSingleDesign, copilotSlideAct, runEverySlide, slidesSummary } from '../designRun.js';
import useProjectOutcomeRunStore from '../../store/useProjectOutcomeRunStore.js';
import { completePlatformWorkflowStep, blockPlatformWorkflowStep } from '../../agent/runs/platformWorkflowRuntime.js';
import useTimelineStore from '../../store/useTimelineStore.js';
import { isReferenceAsset } from '../../utils/assetRoles.js';
import { buildOriginalVideoUrl, buildVideoUrls } from '../../utils/captureProjectThumbnail.js';
import { captureSourceFrameCandidates } from '../sourceFrameCapture.js';
import { dataUrlToBlob } from '../dataUrl.js';
import RokaMark from '../../components/Assistant/RokaMark.jsx';
import {
    isCarouselRequest, slideCountFromText, wantsImages, planCarouselImages, missingImagesMessage,
    missingImagesActions, listCarouselPictures, framesAvailable, sampleVideoFrames, shrinkImage, MAX_CAROUSEL_IMAGES,
} from '../carouselRequest.js';
import './DesignStudioAiDirector.css';

const QUICK_SUGGESTIONS = [
    { label: 'YouTube thumbnail', prompt: 'Create a bold YouTube thumbnail with a large two-line headline and use the strongest available photo from this project.' },
    { label: 'Remove background', prompt: 'Remove the background from the selected image.' },
    { label: 'Animate design', prompt: 'Animate this design with a clean entrance and exit.' },
    { label: 'Check contrast', prompt: 'Review the design for contrast and improve any text that is hard to read.' },
];

// R196: the longest request ROKA reads (the server refuses longer ones).
const MAX_REQUEST_CHARS = 6000;

/** The checklist as saved with the run: no pictures, bounded. */
const checklistRecord = (checklist) => ({ scope: checklist.scope, items: checklist.items.slice(0, 120).map(({ id, kind, must, target, expect, quote, auto }) => ({
    id, kind, must, quote: String(quote || '').slice(0, 200), ...(auto ? { auto: true } : {}),
    target: target?.text ? { text: String(target.text).slice(0, 200) } : target?.layerIds ? { layerIds: target.layerIds.slice(0, 4) } : target?.mediaId ? { mediaId: target.mediaId } : {},
    expect,
})) });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function requestWithDeadline(url, options, timeoutMs, stopSignal = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Design request timed out.')), timeoutMs);
    const onStop = () => controller.abort(new Error('Stopped by the user.'));
    if (stopSignal) { if (stopSignal.aborted) onStop(); else stopSignal.addEventListener('abort', onStop, { once: true }); }
    try { return await authFetch(url, { ...options, signal: controller.signal }); }
    finally { clearTimeout(timer); stopSignal?.removeEventListener?.('abort', onStop); }
}

function getSourceNarrativeContext(timeline) {
    const words = Array.isArray(timeline?.captions) ? timeline.captions : [];
    return words
        .map((word) => String(word?.word || word?.content || word?.text || '').trim())
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 1800);
}

export default function DesignStudioAiDirector({
    layers,
    setLayers,
    selectedLayerIds = [],
    setSelectedLayerIds,
    onDirectionApply,
    onRemoveBackground,
    onSaveAsMotionScene,
    onSaveToTimeline,
    onDesignResult = null,
    setDirections,
    directions,
    selectedFormat,
    setSelectedFormat,
    setShowVariationsTray,
    setBriefText,
    showToast,
    pushUndo,
    format = null,
    brandKit = null,
    mediaAssets = [],
    customComponents = [],
    projectId = null,
    initialPrompt = '',
    platformRunId = '',
    platformStepId = '',
    onInitialPromptConsumed = null,
    onAddMediaAsset = null,
    capturePreview = null,
    // (pageId, layers, opts) => preview data URL of that slide (R196 step 4).
    captureSlide = null,
    onExpandedChange = null,
    // Docked: the chat fills the right panel's ROKA tab, always open, with no
    // floating launcher and no minimize button. Floating stays the default.
    docked = false,
    // Called with the reply text each time ROKA answers (the page uses it to
    // mark the ROKA tab when the reply lands while Properties is shown).
    onAssistantReply = null,
    // The page's carousel builder (DesignStudioPage handleGenerateCarousel).
    // When given, "make a carousel…" in this chat builds slides with the
    // user's pictures instead of a single design.
    onGenerateCarousel = null,
    existingSlides = 1,
    // True when any slide already has work on it: a new carousel then asks
    // whether to replace the slides or add after them.
    designHasContent = false,
    // () => live slides ([{ id, name, layers }]); (layersById) => apply an edit
    // to every slide at once (one undo). Used for "on all 6 slides…".
    getSlides = null,
    onEditAllSlides = null,
    // True when the handed-over first request came from the video editor's
    // ROKA chat: only then may a carousel use still frames from video clips.
    initialPromptFromEditor = false,
}) {
    const [expandedState, setIsExpanded] = useState(!!initialPrompt);
    const isExpanded = docked || expandedState;
    const [promptText, setPromptText] = useState('');
    const [isExecuting, setIsExecuting] = useState(false);
    const [history, setHistory] = useState([
        {
            role: 'assistant',
            text: 'Describe a design or ask for a change. I can use this project’s brand kit, components and images. Each result is one undo.',
        },
    ]);
    const [statusMessage, setStatusMessage] = useState(null);
    const [recoverableRun, setRecoverableRun] = useState(null);
    const autoStartedRef = useRef(false);
    // R196: Stop ends the loop and keeps the best version so far.
    const stopRef = useRef(null);
    const messagesRef = useRef(null);
    const uploadInputRef = useRef(null);
    // A carousel waiting on the user's choice when pictures are short:
    // { text, slideCount, fromEditor, checkpoint }.
    const pendingCarouselRef = useRef(null);
    const [carouselChoiceOpen, setCarouselChoiceOpen] = useState(false);
    const [rerunAfterUpload, setRerunAfterUpload] = useState(false);

    // Keep the newest message in view; in the docked panel the list is tall.
    useEffect(() => {
        const list = messagesRef.current;
        if (list) list.scrollTop = list.scrollHeight;
        const last = history[history.length - 1];
        if (history.length > 1 && last?.role === 'assistant') onAssistantReply?.(last.text);
    }, [history.length]);

    useEffect(() => {
        onExpandedChange?.(isExpanded);
    }, [isExpanded, onExpandedChange]);

    useEffect(() => {
        let live = true;
        const loadRun = platformRunId
            ? useProjectOutcomeRunStore.getState().loadById(platformRunId)
            : projectId ? useProjectOutcomeRunStore.getState().loadLatest(projectId) : Promise.resolve();
        if (!platformRunId && !projectId) return () => { live = false; };
        Promise.resolve(loadRun).then(() => {
            if (!live) return;
            const run = useProjectOutcomeRunStore.getState().run;
            if (!platformRunId && run?.status === 'blocked' && run.stage === 'design_studio' && run.retrySafe) setRecoverableRun(run);
        });
        return () => { live = false; };
    }, [projectId, platformRunId]);

    const handleExecute = async (customPrompt = null, resumeRun = null, { fromEditor = false } = {}) => {
        const textToRun = (customPrompt || promptText).trim();
        if (!textToRun || isExecuting) return;
        if (textToRun.length > MAX_REQUEST_CHARS) {
            setHistory(prev => [...prev, { role: 'assistant', success: false,
                text: `That request is ${textToRun.length.toLocaleString()} characters; I read up to ${MAX_REQUEST_CHARS.toLocaleString()}. Shorten it or split it into two requests.` }]);
            return;
        }

        if (typeof pushUndo === 'function') {
            pushUndo();
        }

        // Add user prompt to history
        setHistory(prev => [...prev, { role: 'user', text: textToRun }]);
        setPromptText('');

        const ctx = {
            layers,
            setLayers,
            selectedLayerIds,
            selectedLayerId: selectedLayerIds[0] || null,
            setSelectedLayerIds,
            applyDirection: onDirectionApply,
            onRemoveBackground,
            handleSaveAsMotionScene: onSaveAsMotionScene,
            setDirections,
            directions,
            selectedFormat,
            setSelectedFormat,
            setShowVariationsTray,
            setBriefText,
            showToast,
        };

        // R170: a whole brief ("create a thumbnail for…") goes straight to the
        // AI in build mode. The local parser understands single commands; it
        // used to claim a long brief whenever it recognised every clause, and
        // the AI was never asked.
        // Quoted copy is content, never an instruction, and a canvas that already
        // has work on it is edited, never rebuilt, unless the request clearly
        // asks for a new design. Deletes are allowed only when the user asked to
        // remove or replace something (outside quotes).
        const { build, routeText, allowDelete, briefKit, editLocks, repairLocks } = requestPolicy(textToRun, { layers, brandKit });
        const platformRun = platformRunId
            ? await useProjectOutcomeRunStore.getState().loadById(platformRunId)
            : null;
        const outcome = resumeRun ? { ok: true, run: resumeRun }
            : platformRunId ? platformRun : await useProjectOutcomeRunStore.getState().start(textToRun, projectId);
        const checkpoint = async (patch) => {
            if (platformRunId && platformStepId) {
                if (patch.status === 'done') {
                    return completePlatformWorkflowStep(platformRunId, platformStepId, {
                        message: patch.result?.message || patch.currentActivity || textToRun,
                        designProjectId: projectId,
                        timelineAssetId: patch.timelineAssetId || null,
                    });
                }
                if (patch.status === 'blocked' || patch.status === 'failed') {
                    return blockPlatformWorkflowStep(platformRunId, platformStepId, patch.stopReason || patch.result?.message || 'The Design Studio step needs attention.');
                }
                const { executionPlan, verification, ...safePatch } = patch;
                if (outcome?.run?.id) return useProjectOutcomeRunStore.getState().update(safePatch);
                return { ok: false, error: 'The saved multi-step ROKA task could not be loaded.' };
            }
            if (outcome?.run?.id) return useProjectOutcomeRunStore.getState().update(patch);
            return { ok: false, error: outcome?.error || 'The design task could not be saved.' };
        };
        const designExecutionPlan = (operations, summary) => {
            const steps = (Array.isArray(operations) ? operations : []).slice(0, 40).map((operation, index) => ({
                id: `design_${index + 1}`,
                action: String(operation?.type || operation?.action || 'design_operation').slice(0, 80),
                domain: 'design_studio',
                label: String(operation?.description || operation?.type || operation?.action || `Design operation ${index + 1}`).replace(/\s+/g, ' ').slice(0, 180),
                status: 'done',
            }));
            return { id: 'design_studio', summary: String(summary || 'Design Studio task').slice(0, 240), domains: ['design_studio'], steps };
        };
        // R196: every call of this request shares one run id (one AI operation)
        // and the agent run's budget; Stop aborts whichever call is in flight.
        const run = makeRun(outcome?.run?.id);
        const { stopper, call } = run;
        let frameCalls = 0;
        setRecoverableRun(null);
        if (resumeRun) await checkpoint({ status: 'finding', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: 'Resuming the saved design request', stopReason: null });
        else if (outcome?.run?.id && !platformRunId) await checkpoint({ status: 'finding', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: 'Planning the design change' });

        // A carousel request builds slides with the user's pictures.
        if (onGenerateCarousel && isCarouselRequest(textToRun) && (existingSlides <= 1 || /^(?:please\s+)?(?:create|make|build|generate|design|turn|cr[ée]e|fais|g[ée]n[èe]re)\b/i.test(routeText.trim()))) {
            await runCarousel({ text: textToRun, slideCount: slideCountFromText(textToRun), fromEditor, checkpoint, run });
            return;
        }

        // "On all 6 slides…": the same change on every slide, one undo.
        if (wantsAllSlides(textToRun) && existingSlides > 1 && typeof getSlides === 'function' && typeof onEditAllSlides === 'function') {
            await runOnAllSlides({ text: textToRun, ctx, allowDelete, editLocks, repairLocks, briefKit, checkpoint, run });
            return;
        }

        // Tier 1: fast local parser, only when the whole message is one short
        // command (R194: a keyword inside a long brief used to hijack it).
        if (!build && isShortCommand(textToRun)) {
            setIsExecuting(true);
            setStatusMessage({ type: 'info', text: 'Applying your change to the design...' });
            let localResult;
            try {
                localResult = await executeDesignCommand(textToRun, ctx);
            } catch (localError) {
                localResult = { success: false, message: localError.message, results: [] };
            }
            const hasUnrecognized = Array.isArray(localResult.results) && localResult.results.some(r => !r.success || /unrecognized/i.test(r.message || ''));
            if (localResult.success && !hasUnrecognized) {
                await checkpoint({ status: 'done', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null,
                    executionPlan: designExecutionPlan(localResult.results?.filter(r => r.success), localResult.message),
                    // R196: a local shortcut runs no checklist, so it is saved as not checked, never as "passed".
                    verification: { status: 'not_checked', completed: true, domains: ['design_studio'], plannedCount: localResult.results?.filter(r => r.success).length || 0, observedCount: 0, unconfirmed: [] },
                    result: { success: true, verified: false, domain: 'design_studio', message: localResult.message } });
                setHistory(prev => [...prev, { role: 'assistant', text: localResult.message, success: true }]);
                setStatusMessage({ type: 'success', text: localResult.message });
                setTimeout(() => setStatusMessage(null), 5000);
                setIsExecuting(false);
                return;
            }
            setIsExecuting(false);
        }

        // Tier 2: the AI art director, with the real format, brand kit,
        // component library, icons and uploads.
        setIsExecuting(true);
        setStatusMessage({ type: 'info', text: build ? 'Finding a strong frame and composing the design...' : 'AI is designing...' });
        const components = [...(Array.isArray(customComponents) ? customComponents : []), ...STARTER_COMPONENTS];
        let media = (Array.isArray(mediaAssets) ? mediaAssets : []).filter(m => m?.url);
        let sourceFrameContext = '';
        let sourceFrameImage = null;
        let sourceNarrativeContext = '';
        let selectedFrameAsset = null;
        const fail = (text) => {
            setHistory(prev => [...prev, { role: 'assistant', text, success: false }]);
            setStatusMessage({ type: 'error', text });
            // The AI response is applied only after it validates into concrete
            // design operations; this failure path runs before setLayers, so the
            // saved request can be replayed without duplicating canvas changes.
            const canRetry = true;
            void checkpoint({ status: 'blocked', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null,
                retrySafe: canRetry, stopReason: text, result: { success: false, verified: false, domain: 'design_studio', message: text } }).then(() => {
                const run = useProjectOutcomeRunStore.getState().run;
                if (canRetry && run?.stage === 'design_studio') setRecoverableRun(run);
            });
        };
        try {
            const activeTimeline = useTimelineStore.getState();
            sourceNarrativeContext = getSourceNarrativeContext(activeTimeline);
            const wantsSourceFrame = build && asksForVideoFrame(routeText);
            let frameNote = '';
            if (wantsSourceFrame) {
                // R194: the frame is a bonus. A frame that cannot be read, chosen
                // or saved never stops the design: ROKA designs without it and says so.
                try {
                    setStatusMessage({ type: 'info', text: 'Choosing a clear frame from your edit...' });
                    const timeline = activeTimeline;
                    const videoTracks = (timeline.tracks || []).filter(track => track?.type === 'video');
                    const videoClips = videoTracks.flatMap(track => track.clips || []).filter(clip => clip?.assetId);
                    const playhead = Number(timeline.currentTime) || 0;
                    const timelineClip = videoClips.find(clip => playhead >= Number(clip.start || 0)
                        && playhead < Number(clip.start || 0) + Number(clip.duration || clip.sourceDuration || 0)) || videoClips[0];
                    const sourceAsset = (timeline.assets || []).find(asset => asset?.id === timelineClip?.assetId && String(asset?.type || '').toLowerCase() === 'video' && !isReferenceAsset(asset));
                    let candidates = [];
                    const frameUrls = [...new Set([buildOriginalVideoUrl(sourceAsset), ...buildVideoUrls(sourceAsset)].filter(Boolean))];
                    for (const url of frameUrls) {
                        candidates = await captureSourceFrameCandidates(url, {
                            start: Number(timelineClip?.sourceStart ?? timelineClip?.offset ?? timelineClip?.trimStart ?? 0),
                            duration: Number(timelineClip?.sourceDuration ?? timelineClip?.duration ?? 0),
                        });
                        if (candidates.length) break;
                    }
                    if (!candidates.length) throw new Error('I could not read frames from the video in your edit');

                    let selected = [...candidates].sort((a, b) => b.clarity - a.clarity)[0];
                    sourceFrameImage = selected.image;
                    let selectionNotes = 'Selected the clearest sampled frame from the active video.';
                    let selectionFailure = null;
                    for (let attempt = 0; attempt < 2; attempt++) {
                        try {
                            frameCalls++;
                            const selection = await call('/api/ai/design-source-frame', { prompt: textToRun, narrativeContext: sourceNarrativeContext, frames: candidates.map(({ time, image, clarity }) => ({ time, image, clarity })) }, 10_000);
                            const choice = await selection.json().catch(() => null);
                            if (selection.ok && choice?.success && Number.isInteger(choice.bestIndex) && candidates[choice.bestIndex]) {
                                selected = candidates[choice.bestIndex];
                                sourceFrameImage = selected.image;
                                selectionNotes = [choice.visualNotes, `Subject ${choice.subjectPlacement}; text-safe area ${choice.textSafeArea}`, choice.reason].filter(Boolean).join('. ');
                                selectionFailure = null;
                                break;
                            }
                            if (selection.status === 402) { selectionFailure = new Error(choice?.message || 'no AI operations left'); break; }
                            selectionFailure = new Error(choice?.error || 'The frame selection response was unreadable.');
                        } catch (error) { selectionFailure = error; }
                    }
                    if (selectionFailure) console.warn('[DesignStudioAiDirector] using sharpest frame after two selection attempts:', selectionFailure.message);

                    const imageBlob = dataUrlToBlob(selected.image);
                    const uploadBody = new FormData();
                    uploadBody.append('image', imageBlob, `design-source-frame-${Math.round(selected.time)}s.jpg`);
                    const uploadResponse = await authFetch('/api/assets/image', { method: 'POST', body: uploadBody });
                    const uploaded = await uploadResponse.json().catch(() => null);
                    if (!uploadResponse.ok || !uploaded?.mediaUrl) throw new Error(uploaded?.error || 'the chosen frame could not be saved to your media');
                    const frameAsset = {
                        id: `source-frame-${Date.now()}`,
                        name: `Video frame · ${Math.floor(selected.time / 60)}:${String(Math.floor(selected.time % 60)).padStart(2, '0')}`,
                        url: uploaded.mediaUrl,
                        sourceUrl: uploaded.sourceUrl,
                        type: 'image',
                        mimeType: 'image/jpeg',
                        origin: 'design-studio-source-frame',
                        sourceTime: selected.time,
                    };
                    selectedFrameAsset = frameAsset;
                    media = [...media, frameAsset];
                    onAddMediaAsset?.(frameAsset);
                    sourceFrameContext = `${selectionNotes}. The chosen image is available as Media id ${frameAsset.id}. Place it as a deliberate focal image layer and compose typography around its subject.`;
                } catch (frameError) {
                    console.warn('[DesignStudioAiDirector] designing without a video frame:', frameError?.message || frameError);
                    sourceFrameImage = null;
                    sourceFrameContext = '';
                    selectedFrameAsset = null;
                    frameNote = ' I could not use a frame from your video this time, so the design does not include one.';
                }
            }

            // R196: the whole request runs in designRun.js (checklist, the loop,
            // the reply), the same code the benchmark runs.
            const showOnCanvas = (next) => { if (typeof setLayers === 'function') setLayers(next); };
            const beforeLayers = Array.isArray(layers) ? layers.map(l => ({ ...l })) : [];
            let outcomeOfRun;
            try {
                outcomeOfRun = await runSingleDesign({
                    call,
                    signal: stopper.signal,
                    show: showOnCanvas,
                    progress: (text) => setStatusMessage({ type: 'info', text }),
                    loadFonts: loadFontsForLayers,
                    capture: typeof capturePreview === 'function' ? async (candidate) => {
                        showOnCanvas(candidate);
                        if (typeof setSelectedLayerIds === 'function') setSelectedLayerIds([]);
                        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                        return capturePreview({ maxWidth: 1024, mime: 'image/jpeg', quality: 0.82 });
                    } : null,
                }, {
                    textToRun, layers, selectedLayerIds, format, selectedFormat, brandKit,
                    media, mediaAssets, components,
                    sourceFrameImage, sourceFrameContext, sourceNarrativeContext, selectedFrameAsset,
                    frameCalls, frameNote,
                });
            } catch (loopError) {
                if (loopError instanceof LoopStopped) {
                    showOnCanvas(beforeLayers);
                    const text = 'Stopped. Nothing was changed.';
                    setHistory(prev => [...prev, { role: 'assistant', text, success: false }]);
                    setStatusMessage({ type: 'info', text });
                    void checkpoint({ status: 'stopped', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null, stopReason: text,
                        result: { success: false, verified: false, domain: 'design_studio', message: text } });
                    return;
                }
                if (loopError instanceof ActError) { fail(loopError.message); return; }
                throw loopError;
            }
            const { loop, checklist, data } = outcomeOfRun;
            const replyMessage = outcomeOfRun.reply;
            const result = { ...loop.first, layers: loop.layers };
            const { checked, reviewed } = loop;
            const reviewScore = loop.review?.score ?? null;
            const failedCount = checked.mustFailed.length;
            if (typeof setLayers === 'function') setLayers(result.layers);
            if (typeof setSelectedLayerIds === 'function' && result.selectIds?.length) setSelectedLayerIds(result.selectIds.filter(id => result.layers.some(l => l.id === id)).slice(0, 40));
            if (platformRunId && result.applied <= 0) {
                fail('The design step did not produce any visible changes, so I paused the larger task instead of claiming it was complete.');
                return;
            }
            const nextPlatformStep = platformRun?.run?.executionPlan?.steps?.find(item => item.status === 'queued');
            let timelineAssetId = null;
            if (platformRunId && ['editing', 'motion'].includes(nextPlatformStep?.domain)) {
                setStatusMessage({ type: 'info', text: 'Saving the editable motion scene to your video timeline...' });
                const timelineSave = typeof onSaveAsMotionScene === 'function' ? await onSaveAsMotionScene() : false;
                if (!timelineSave?.assetId) {
                    fail(timelineSave?.message || 'The design was created, but I could not save its editable motion scene to the video timeline. I paused before the editor step so the work is not lost.');
                    return;
                }
                timelineAssetId = timelineSave.assetId;
            }
            const completion = await checkpoint({ status: loop.stopped ? 'stopped' : 'done', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null,
                ...(loop.stopped ? { stopReason: 'Stopped by the user; the best version so far was kept.' } : {}),
                timelineAssetId,
                executionPlan: designExecutionPlan(data?.operations, replyMessage),
                criteria: checklistRecord(checklist),
                verification: verificationRecord(checked, { reviewed, reviewScore, rounds: loop.rounds, calls: loop.calls, stopped: loop.stopped, endedBecause: loop.reason }),
                result: { success: true, verified: failedCount === 0, domain: 'design_studio', message: replyMessage, applied: result.applied, skipped: result.skipped } });
            if (platformRunId && !completion?.ok) {
                fail(completion?.error || 'The design is ready, but ROKA could not save the handoff to the next step. The task is paused so it can be resumed safely.');
                return;
            }
            setHistory(prev => [...prev, { role: 'assistant', text: replyMessage, success: true }]);
            if (typeof onDesignResult === 'function') {
                try {
                    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                    const preview = typeof capturePreview === 'function' ? await capturePreview() : null;
                    await onDesignResult({ message: replyMessage, preview });
                } catch (handoffError) {
                    console.warn('[DesignStudioAiDirector] chat result handoff failed:', handoffError.message);
                }
            }
            setStatusMessage({ type: 'success', text: replyMessage });
            if (typeof showToast === 'function') showToast(failedCount ? 'Done, with gaps: see the chat.' : (data.message || 'Updated the design.'));
        } catch (err) {
            console.error('[DesignStudioAiDirector] AI error:', err.message);
            fail('The AI could not be reached. Check your connection and try again.');
        } finally {
            if (stopRef.current === stopper) stopRef.current = null;
            setIsExecuting(false);
            setTimeout(() => setStatusMessage(null), 6000);
        }
    };

    const say = (text, extra = {}) => setHistory(prev => [...prev, { role: 'assistant', text, ...extra }]);

    // R196: one request = one run id (one AI operation), one Stop, the agent run's budget.
    const makeRun = (agentRunId = null) => {
        const stopper = new AbortController();
        stopRef.current = stopper;
        const runHeaders = {
            'X-Vibed-Run-Id': newDesignRunId(),
            ...(UUID_RE.test(String(agentRunId || '')) ? { 'X-Vibed-Agent-Run': agentRunId, 'X-Vibed-Agent-Step': 'design_studio' } : {}),
        };
        const call = (url, body, timeoutMs) => requestWithDeadline(url, { method: 'POST', headers: runHeaders, body: JSON.stringify(body) }, timeoutMs, stopper.signal);
        return { stopper, runHeaders, call };
    };

    // R196 step 4: the loop on every slide (designRun.js runEverySlide).
    const checkEverySlide = ({ slides, run, ...rest }) => runEverySlide({
        call: run.call,
        signal: run.stopper.signal,
        progress: (text) => setStatusMessage({ type: 'info', text }),
        loadFonts: loadFontsForLayers,
        captureSlide: typeof captureSlide === 'function' ? (id, candidate) => captureSlide(id, candidate, { maxWidth: 1024, mime: 'image/jpeg', quality: 0.82 }) : null,
    }, {
        slides, ...rest, format, selectedFormat,
        components: [...(Array.isArray(customComponents) ? customComponents : []), ...STARTER_COMPONENTS],
        media: (Array.isArray(mediaAssets) ? mediaAssets : []).filter(m => m?.url),
    });

    // The same request on every slide. Each slide is edited from ITS OWN layers
    // (the local parser first, then the AI), checked and repaired by the loop
    // (R196 step 4), the inner slides made to match, and the page applies every
    // slide at once as one undo.
    const runOnAllSlides = async ({ text, ctx, allowDelete, editLocks, repairLocks, briefKit, checkpoint, run }) => {
        const live = getSlides() || [];
        const activeId = live.find(p => p.layers === layers)?.id || null;
        const slides = live.map(p => ({ ...p, layers: (p.layers || []).map(l => ({ ...l })) }));
        setIsExecuting(true);
        let outcome;
        try {
            // One model call adds the wishes code cannot read, for every slide.
            let modelItems = [];
            try {
                setStatusMessage({ type: 'info', text: 'Reading your request' });
                const res = await run.call('/api/ai/design-checklist', { prompt: text, items: [], layers: slides[0]?.layers?.map(l => ({ id: l.id, type: l.type, name: l.name, text: l.text })) || [] }, 15_000);
                const body = await res.json().catch(() => null);
                if (res.ok && body?.success) modelItems = body.items || [];
            } catch { /* the code checklist still applies */ }
            const actFor = async (slide, i, { components, media, keepSizes }) => {
                let slideLayers = slide.layers;
                const localCtx = {
                    ...ctx,
                    get layers() { return slideLayers; },
                    setLayers: (next) => { slideLayers = typeof next === 'function' ? next(slideLayers) : next; },
                    selectedLayerIds: [], selectedLayerId: null, setSelectedLayerIds: () => {},
                };
                if (isShortCommand(text)) {
                    let local = null;
                    try { local = await executeDesignCommand(text, localCtx); } catch { local = null; }
                    const localOk = local?.success && Array.isArray(local.results) && local.results.length > 0
                        && !local.results.some(r => !r.success || /unrecognized/i.test(r.message || ''));
                    if (localOk && slideLayers !== slide.layers) return { layers: slideLayers, applied: 1, noCall: true };
                }
                return copilotSlideAct({ call: run.call, signal: run.stopper.signal }, {
                    slide, index: i, count: slides.length, text, format, selectedFormat, briefKit, components, media, allowDelete, editLocks, keepSizes,
                });
            };
            outcome = await checkEverySlide({
                slides, run, text, actFor, allowDelete, repairLocks, briefKit,
                checklistFor: (slide) => mergeModelItems(buildChecklist(text, { layers: slide.layers, build: false, allowDelete, media: mediaAssets, format }), modelItems, text),
            });
        } finally {
            setIsExecuting(false);
        }
        const { changed, reports, stopped, aligned, quota } = outcome;
        const count = Object.keys(changed).length;
        const summary = slidesSummary(reports, aligned);
        if (count === 0) {
            onEditAllSlides({}, { base: slides, activeId, quiet: true });
            const message = stopped ? 'Stopped. Nothing was changed.' : `Nothing was changed on any slide.${summary.gaps.length ? ` ${summary.gaps.slice(0, 3).join('; ')}.` : ''}`;
            say(message, { success: false });
            setStatusMessage({ type: 'error', text: message });
            await checkpoint({ status: stopped ? 'stopped' : 'blocked', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null, retrySafe: !stopped, stopReason: message, verification: summary.verification, result: { success: false, verified: false, domain: 'design_studio', message } });
            return;
        }
        onEditAllSlides(changed, { base: slides, activeId });
        const lead = stopped
            ? `Stopped. I kept the best version of the ${count} slide${count === 1 ? '' : 's'} done so far.`
            : summary.gaps.length ? `Changed ${count} of ${slides.length} slides.` : `Done. Changed ${count} of ${slides.length} slides, and every check passed.`;
        const message = `${lead}${summary.note}${quota ? ` Stopped early: ${quota}.` : ''} One undo reverts all of them.`;
        say(message, { success: true });
        setStatusMessage({ type: 'success', text: message });
        setTimeout(() => setStatusMessage(null), 5000);
        await checkpoint({ status: stopped ? 'stopped' : 'done', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null,
            verification: summary.verification,
            result: { success: true, verified: summary.verification.status === 'passed', domain: 'design_studio', message } });
    };

    const runCarousel = async ({ text, slideCount, fromEditor = false, checkpoint = async () => {}, proceed = false, placement = null, run = null }) => {
        // A design that already has slides: replace them, or add after them? Ask
        // unless the request says. It used to always add after them.
        let where = placement;
        if (!where && designHasContent) {
            const routed = withoutQuoted(text).toLowerCase();
            if (/\b(?:replace|instead|start over|from scratch|remplace|a la place|recommence)\b/.test(routed)) where = 'replace';
            else if (/\b(?:add|append|after|more slides|extra slides|ajoute|apres|en plus)\b/.test(routed)) where = 'append';
        }
        if (!where && designHasContent) {
            pendingCarouselRef.current = { text, slideCount, fromEditor, checkpoint, proceed, choice: 'placement' };
            setCarouselChoiceOpen(true);
            say(`This design already has ${existingSlides} slide${existingSlides === 1 ? '' : 's'}. Replace them with the new carousel, or add the new slides after them?`,
                { actions: [{ id: 'replace', label: 'Replace my slides' }, { id: 'append', label: 'Add after them' }] });
            setStatusMessage(null);
            await checkpoint({ status: 'blocked', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null, retrySafe: false, stopReason: 'ROKA is asking whether to replace the slides.' });
            return;
        }
        const timelineAssets = useTimelineStore.getState().assets || [];
        const pictures = listCarouselPictures({ studioMedia: mediaAssets, timelineAssets });
        const frameCount = fromEditor ? framesAvailable(timelineAssets) : 0;
        const plan = planCarouselImages({ slideCount, have: Math.min(MAX_CAROUSEL_IMAGES, pictures.length + frameCount), wanted: wantsImages(text) });
        if (plan.ask && !proceed) {
            pendingCarouselRef.current = { text, slideCount, fromEditor, checkpoint, plan, placement: where };
            setCarouselChoiceOpen(true);
            say(missingImagesMessage(plan, { slideCount }), { actions: missingImagesActions(plan) });
            setStatusMessage(null);
            await checkpoint({ status: 'blocked', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null,
                retrySafe: false, stopReason: 'ROKA is waiting for more pictures for the carousel.' });
            return;
        }
        pendingCarouselRef.current = null;
        setCarouselChoiceOpen(false);
        setIsExecuting(true);
        try {
            let all = plan.useImages ? pictures : [];
            if (plan.useImages && fromEditor && frameCount > 0 && all.length < MAX_CAROUSEL_IMAGES) {
                setStatusMessage({ type: 'info', text: 'Taking still frames from your video clips...' });
                const frames = await sampleVideoFrames(timelineAssets, Math.min(frameCount, MAX_CAROUSEL_IMAGES - all.length));
                all = [...all, ...frames];
            }
            setStatusMessage({ type: 'info', text: all.length
                ? `Looking at ${all.length} picture${all.length === 1 ? '' : 's'} and designing ${slideCount} slides...`
                : `Designing ${slideCount} slides...` });
            // Pictures that are not stored in Design Studio yet get a portable
            // copy, so a used one still shows after this session.
            const media = [];
            const images = [];
            for (const picture of all.slice(0, MAX_CAROUSEL_IMAGES)) {
                let url = picture.url;
                if (!picture.inStudio && !String(url).startsWith('data:')) url = await shrinkImage(url, 1600, 0.86);
                if (!url) continue;
                const thumb = picture.analysis ? null : await shrinkImage(url, 512);
                media.push({ id: picture.id, name: picture.name, kind: picture.kind, url, analysis: picture.analysis, sourceTime: picture.sourceTime });
                images.push({ id: picture.id, name: picture.name, kind: picture.kind, analysis: picture.analysis || undefined, thumb: thumb || undefined });
            }
            const carouselRun = run || makeRun(useProjectOutcomeRunStore.getState().run?.id);
            const result = await onGenerateCarousel({ topic: text, slideCount, images, media, placement: where || 'replace', headers: carouselRun.runHeaders });
            if (!result) {
                const message = 'The carousel could not be built. Nothing was changed. Try again.';
                say(message, { success: false });
                setStatusMessage({ type: 'error', text: message });
                await checkpoint({ status: 'blocked', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null, retrySafe: true, stopReason: message, result: { success: false, verified: false, domain: 'design_studio', message } });
                return;
            }
            const used = Array.isArray(result.usedImageIds) ? result.usedImageIds.length : 0;
            // R196 step 4: every new slide goes through the loop (checks, the
            // look, repairs), then the inner slides are made to match.
            let checkNote = '';
            let verification = null;
            let stopped = false;
            const allPages = Array.isArray(result.pages) ? result.pages : null;
            if (allPages) {
                const built = new Set(result.builtIds || []);
                const newSlides = allPages.filter(p => built.has(p.id)).map(p => ({ ...p, layers: p.layers.map(l => ({ ...l })) }));
                const outcome = await checkEverySlide({
                    slides: newSlides, run: carouselRun, text, allowDelete: false, briefKit: brandKit,
                    actFor: async (slide) => ({ layers: slide.layers, applied: 0, noCall: true }),
                    checklistFor: () => ({ scope: 'slide', items: [] }),
                });
                stopped = outcome.stopped;
                const summary = slidesSummary(outcome.reports, outcome.aligned);
                const countGap = (result.slides || 0) !== slideCount ? ` I made ${result.slides} slides, not ${slideCount}.` : '';
                const pictureGap = images.length >= slideCount && used < Math.min(slideCount, images.length) ? ` Only ${used} slide${used === 1 ? ' has' : 's have'} one of your pictures.` : '';
                checkNote = `${summary.note}${countGap}${pictureGap}`;
                verification = { ...summary.verification, ...(countGap || pictureGap ? { status: 'failed' } : {}) };
                // One undo returns to the slides before the carousel, whatever was repaired.
                if (Object.keys(outcome.changed).length) onEditAllSlides(outcome.changed, { base: allPages, undoTo: result.previous, activeId: newSlides[0]?.id });
                else onEditAllSlides({}, { base: allPages, activeId: newSlides[0]?.id, quiet: true });
            }
            const message = `${stopped ? 'Stopped while checking the slides; I kept the best version so far. ' : ''}Built ${result.slides || slideCount} slides${images.length ? ` using ${used} of your ${images.length} picture${images.length === 1 ? '' : 's'}` : ''}.${result.switchedFormat ? ' Switched to the 1080 × 1350 carousel size.' : ''}${checkNote}`;
            say(message, { success: true });
            setStatusMessage({ type: 'success', text: message });
            setTimeout(() => setStatusMessage(null), 5000);
            await checkpoint({ status: stopped ? 'stopped' : 'done', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null,
                ...(verification ? { verification } : {}),
                result: { success: true, verified: verification ? verification.status === 'passed' : false, domain: 'design_studio', message } });
        } catch (err) {
            console.error('[DesignStudioAiDirector] carousel failed:', err);
            const message = 'The carousel could not be built. Nothing was changed. Try again.';
            say(message, { success: false });
            setStatusMessage({ type: 'error', text: message });
        } finally {
            setIsExecuting(false);
        }
    };

    const handleCarouselChoice = (choice) => {
        const pending = pendingCarouselRef.current;
        if (!pending || isExecuting) return;
        if (choice === 'replace' || choice === 'append') {
            setHistory(prev => [...prev, { role: 'user', text: choice === 'replace' ? 'Replace my slides' : 'Add after them' }]);
            void runCarousel({ ...pending, placement: choice });
            return;
        }
        if (choice === 'upload') { uploadInputRef.current?.click(); return; }
        const slideCount = choice === 'fewer' && pending.plan?.fewerSlides ? pending.plan.fewerSlides : pending.slideCount;
        setHistory(prev => [...prev, { role: 'user', text: choice === 'fewer' ? `Make ${slideCount} slides` : 'Continue anyway' }]);
        void runCarousel({ ...pending, slideCount, proceed: true });
    };

    const handleCarouselUpload = async (event) => {
        const files = [...(event.target.files || [])].filter(file => file.type.startsWith('image/'));
        event.target.value = '';
        if (!files.length) return;
        let added = 0;
        for (const file of files) {
            const raw = await new Promise(resolve => {
                const reader = new FileReader();
                reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
                reader.onerror = () => resolve(null);
                reader.readAsDataURL(file);
            });
            const url = raw ? (await shrinkImage(raw, 1600, 0.88)) || raw : null;
            if (!url) continue;
            onAddMediaAsset?.({ id: `studio_media_${Date.now()}_${added}`, name: file.name.replace(/\.[^.]+$/, ''), type: 'image', url, thumbnailUrl: url, mimeType: 'image/jpeg', origin: 'design-studio' });
            added += 1;
        }
        if (!added) { say('Those files could not be read as pictures.', { success: false }); return; }
        setHistory(prev => [...prev, { role: 'user', text: `Uploaded ${added} picture${added === 1 ? '' : 's'}` }]);
        // Re-check once the page has the new pictures (next render).
        setRerunAfterUpload(true);
    };

    useEffect(() => {
        if (!rerunAfterUpload) return;
        setRerunAfterUpload(false);
        const pending = pendingCarouselRef.current;
        if (pending) void runCarousel({ ...pending, proceed: false });
    }, [rerunAfterUpload, mediaAssets]);

    useEffect(() => {
        const prompt = String(initialPrompt || '').trim();
        if (!prompt || !projectId || autoStartedRef.current) return;
        autoStartedRef.current = true;
        setIsExpanded(true);
        onInitialPromptConsumed?.();
        void handleExecute(prompt, null, { fromEditor: initialPromptFromEditor });
    }, [initialPrompt, projectId, platformRunId, platformStepId]);

    if (!isExpanded) {
        return (
            <button
                className="ds-roka-launcher"
                type="button"
                onClick={() => setIsExpanded(true)}
                aria-label="Open ROKA design assistant"
            >
                <RokaMark state={isExecuting ? 'reading' : 'listening'} size={22} />
                <span>ROKA</span>
                <span className={`ds-roka-presence${isExecuting ? ' is-working' : ''}`} />
            </button>
        );
    }

    return (
        <section className={`ds-roka-chat${docked ? ' ds-roka-chat--docked' : ''}`} aria-label="ROKA Design Studio chat">
            <header className="ds-roka-chat__header">
                <div className="ds-roka-chat__identity">
                    <span className="ds-roka-chat__mark"><RokaMark state={isExecuting ? 'reading' : 'listening'} size={28} /></span>
                    <div className="ds-roka-chat__identity-copy">
                        <strong>ROKA</strong>
                        <span>DESIGN ASSISTANT</span>
                    </div>
                </div>
                <div className="ds-roka-chat__header-actions">
                    <span className={`ds-roka-chat__status${isExecuting ? ' is-working' : ''}`} role="status">
                        <i />{isExecuting ? 'WORKING' : 'READY'}
                    </span>
                    {!docked && (
                        <button className="ds-roka-chat__icon-button" type="button" onClick={() => setIsExpanded(false)} aria-label="Minimize ROKA chat" title="Minimize">
                            <ChevronDown size={18} />
                        </button>
                    )}
                </div>
            </header>

            <div className="ds-roka-chat__messages" aria-live="polite" ref={messagesRef}>
                {history.map((msg, i) => (
                    <div key={i} className={`ds-roka-chat__message ds-roka-chat__message--${msg.role}`}>
                        {msg.role === 'assistant' && <span className="ds-roka-chat__message-mark"><RokaMark state="listening" size={17} /></span>}
                        {Array.isArray(msg.actions) && carouselChoiceOpen && i === history.length - 1 ? (
                            <span className="ds-roka-chat__message-body">
                                {msg.text}
                                <span className="ds-roka-chat__actions" role="group" aria-label="Carousel pictures">
                                    {msg.actions.map(action => (
                                        <button key={action.id} type="button" disabled={isExecuting} onClick={() => handleCarouselChoice(action.id)}>{action.label}</button>
                                    ))}
                                </span>
                            </span>
                        ) : msg.text}
                    </div>
                ))}
                <input ref={uploadInputRef} type="file" accept="image/*" multiple hidden onChange={handleCarouselUpload} aria-hidden="true" tabIndex={-1} />
            </div>

            {statusMessage && (
                <div className={`ds-roka-chat__activity ds-roka-chat__activity--${statusMessage.type || 'info'}`} role="status">
                    {statusMessage.type === 'info' ? <Loader2 size={14} /> : <i />}
                    <span>{statusMessage.text}</span>
                </div>
            )}

            {recoverableRun && (
                <div className="ds-roka-chat__recovery" role="status">
                    <strong>Design task paused</strong>
                    <span>{recoverableRun.stopReason || 'The saved design request can be retried safely.'}</span>
                    <button type="button" disabled={isExecuting} onClick={() => handleExecute(recoverableRun.goal?.request, recoverableRun)}>
                        Try again
                    </button>
                </div>
            )}

            <div className="ds-roka-chat__suggestions" aria-label="Suggested design requests">
                <span className="ds-roka-chat__suggestions-label">TRY ASKING</span>
                <div className="ds-roka-chat__suggestions-list">
                    {QUICK_SUGGESTIONS.map(suggestion => (
                        <button key={suggestion.label} type="button" disabled={isExecuting} onClick={() => handleExecute(suggestion.prompt)}>
                            {suggestion.label}
                        </button>
                    ))}
                </div>
            </div>

            <form className="ds-roka-chat__composer" onSubmit={event => { event.preventDefault(); handleExecute(); }}>
                <input
                    type="text"
                    value={promptText}
                    onChange={event => setPromptText(event.target.value)}
                    placeholder="Describe a design or ask for a change…"
                    aria-label="Message ROKA"
                />
                {isExecuting ? (
                    <button type="button" className="ds-roka-chat__stop" onClick={() => stopRef.current?.abort()} aria-label="Stop and keep the best version so far" title="Stop and keep the best version so far">
                        <Square size={14} fill="currentColor" />
                    </button>
                ) : (
                    <button type="submit" disabled={!promptText.trim()} aria-label="Send message">
                        <ArrowUp size={19} />
                    </button>
                )}
            </form>
        </section>
    );
}
