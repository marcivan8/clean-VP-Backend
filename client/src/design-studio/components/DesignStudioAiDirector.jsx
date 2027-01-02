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
import { ArrowUp, ChevronDown, Loader2 } from 'lucide-react';
import { executeDesignCommand } from '../../agent/DesignStudioCommandRegistry.js';
import { authFetch } from '../../utils/authFetch.js';
import { STARTER_COMPONENTS } from '../designSystem.js';
import { applyDesignOperations, buildComponentCatalog, isBuildRequest, hasCanvasContent } from '../designOperations.js';
import { withoutQuoted, asksToRemove } from '../quotedText.js';
import { brandKitForBrief, statedFontSizes, namesColours, wantsAllSlides, asksForNewWords, isShortCommand, asksForVideoFrame, asksToMove } from '../briefConstraints.js';
import { buildChecklist } from '../designChecklist.js';
import { checkDesign, setExact, describeGaps, verificationRecord } from '../designChecks.js';
import { loadFontsForLayers } from '../textWrap.js';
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

async function requestWithDeadline(url, options, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Design request timed out.')), timeoutMs);
    try { return await authFetch(url, { ...options, signal: controller.signal }); }
    finally { clearTimeout(timer); }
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
        const canvasHasContent = hasCanvasContent(layers);
        const build = isBuildRequest(textToRun, { canvasHasContent });
        const routeText = withoutQuoted(textToRun);
        const allowDelete = build || asksToRemove(textToRun);
        // What the user stated exactly wins over the brand kit and over the
        // critic's repair pass; an edit that asked for no new words keeps them.
        const briefKit = brandKitForBrief(brandKit, textToRun);
        // R195: an edit that is not about placement keeps every layer where
        // it is (the AI used to move an arrow and a footer it was not asked about).
        const keepPlacement = !build && !asksToMove(textToRun);
        const statesPositions = /\b[xy]\s*[:=]?\s*-?\d/i.test(routeText);
        const editLocks = [
            ...(build || asksForNewWords(textToRun) ? [] : ['text']),
            ...(keepPlacement ? ['x', 'y'] : []),
        ];
        const repairLocks = ['text',
            ...(statedFontSizes(textToRun).length ? ['fontSize'] : []),
            ...(namesColours(textToRun) ? ['fill', 'stroke', 'textGradient', 'textGlow', 'textShadow'] : []),
            ...(keepPlacement || statesPositions ? ['x', 'y'] : [])];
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
        setRecoverableRun(null);
        if (resumeRun) await checkpoint({ status: 'finding', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: 'Resuming the saved design request', stopReason: null });
        else if (outcome?.run?.id && !platformRunId) await checkpoint({ status: 'finding', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: 'Planning the design change' });

        // A carousel request builds slides with the user's pictures.
        if (onGenerateCarousel && isCarouselRequest(textToRun) && (existingSlides <= 1 || /^(?:please\s+)?(?:create|make|build|generate|design|turn|cr[ée]e|fais|g[ée]n[èe]re)\b/i.test(routeText.trim()))) {
            await runCarousel({ text: textToRun, slideCount: slideCountFromText(textToRun), fromEditor, checkpoint });
            return;
        }

        // "On all 6 slides…": the same change on every slide, one undo.
        if (wantsAllSlides(textToRun) && existingSlides > 1 && typeof getSlides === 'function' && typeof onEditAllSlides === 'function') {
            await runOnAllSlides({ text: textToRun, ctx, allowDelete, editLocks, briefKit, checkpoint });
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
                            const selection = await requestWithDeadline('/api/ai/design-source-frame', {
                                method: 'POST',
                                body: JSON.stringify({ prompt: textToRun, narrativeContext: sourceNarrativeContext, frames: candidates.map(({ time, image, clarity }) => ({ time, image, clarity })) }),
                            }, 10_000);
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

            // R196: the checklist is written before any layer changes, and it
            // decides what ROKA may call done.
            const beforeLayers = Array.isArray(layers) ? layers.map(l => ({ ...l })) : [];
            const checklist = buildChecklist(textToRun, { layers: beforeLayers, selectedLayerIds, build, allowDelete, media: mediaAssets, format });
            const askedCount = checklist.items.filter(i => !i.auto).length;
            setStatusMessage({ type: 'info', text: askedCount ? `Reading your request: ${askedCount} thing${askedCount === 1 ? '' : 's'} to do` : 'Building the design' });
            // Check the facts, write any stated value that is wrong straight onto
            // its layer (no model call), and check again.
            const checkFacts = async (candidate) => {
                try { await loadFontsForLayers(candidate); } catch { /* measured with the fallback font */ }
                let checked = checkDesign(candidate, checklist, { format, before: beforeLayers });
                let out = candidate;
                if (checked.mustFailed.length) {
                    const exact = setExact(candidate, checklist, checked, { before: beforeLayers });
                    if (exact.fixed.length) {
                        out = exact.layers;
                        checked = checkDesign(out, checklist, { format, before: beforeLayers });
                    }
                }
                return { layers: out, checked };
            };
            const modelMedia = selectedFrameAsset
                ? [...media.filter(item => item.id !== selectedFrameAsset.id).slice(-19), selectedFrameAsset]
                : media.slice(0, 20);
            const res = await requestWithDeadline('/api/ai/design-copilot', {
                method: 'POST',
                body: JSON.stringify({
                    prompt: textToRun,
                    mode: build ? 'build' : 'edit',
                    layers: Array.isArray(layers) ? layers : [],
                    selectedLayerId: selectedLayerIds[0] || null,
                    format: { w: format?.w || 1280, h: format?.h || 720, id: format?.id || selectedFormat },
                    brandKit: briefKit,
                    catalog: buildComponentCatalog(components),
                    media: modelMedia.map(m => ({ id: m.id, name: m.name })),
                    sourceFrameContext,
                    sourceFrameImage,
                    sourceNarrativeContext,
                }),
            }, 24_000);
            const data = await res.json().catch(() => null);
            if (res.status === 402) { fail(data?.message || 'You have used your AI operations for this month.'); return; }
            if (!res.ok || !data?.success) { fail(data?.error || 'The AI could not design that. Try describing it differently.'); return; }

            let result = applyDesignOperations(layers, data.operations, { components, media, format, mode: build ? 'build' : 'edit', allowDelete, lockedKeys: editLocks, keepFontSizes: statedFontSizes(textToRun).length > 0 });
            if (result.applied === 0) {
                // R30: never "done" over an unchanged canvas.
                fail(`Nothing was changed. ${result.skipped.length ? `The AI proposed ${result.skipped.slice(0, 3).join(', ')}, which could not be applied.` : 'The AI did not propose a usable change.'}`);
                return;
            }
            if (selectedFrameAsset && !result.layers.some(layer => layer.type === 'image' && layer.src === selectedFrameAsset.url)) {
                const frameLayer = {
                    id: `source-frame-layer-${Date.now()}`,
                    name: selectedFrameAsset.name,
                    type: 'image',
                    origin: 'design-studio-source-frame',
                    src: selectedFrameAsset.url,
                    x: 0,
                    y: 0,
                    w: Number(format?.w) || 1280,
                    h: Number(format?.h) || 720,
                    imageFit: 'cover',
                    opacity: 100,
                    visible: true,
                    locked: false,
                };
                const backgroundIndex = result.layers.findIndex(layer => layer.type === 'bg' || layer.id === 'background');
                const insertAt = backgroundIndex >= 0 ? backgroundIndex + 1 : 0;
                result.layers.splice(insertAt, 0, frameLayer);
                result.applied += 1;
            }
            setStatusMessage({ type: 'info', text: 'Checking the result' });
            let facts = await checkFacts(result.layers);
            result = { ...result, layers: facts.layers };
            let qualityNote = '';
            let reviewScore = null;
            let reviewed = false;
            // Review the actual canvas after every successful AI design change,
            // including edits to an existing composition. A visual defect can
            // be introduced by a small edit just as easily as by a new build.
            if (result.applied > 0 && typeof capturePreview === 'function') {
                setStatusMessage({ type: 'info', text: 'Reviewing the rendered design...' });
                if (typeof setLayers === 'function') setLayers(result.layers);
                if (typeof setSelectedLayerIds === 'function') setSelectedLayerIds([]);
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                const preview = await capturePreview({ maxWidth: 1024, mime: 'image/jpeg', quality: 0.82 });
                if (preview) {
                    try {
                        const reviewResponse = await requestWithDeadline('/api/ai/design-review', {
                            method: 'POST',
                            body: JSON.stringify({ preview, brief: textToRun, narrativeContext: sourceNarrativeContext, format, brandKit: briefKit, layers: result.layers }),
                        }, 30_000);
                        const review = await reviewResponse.json().catch(() => null);
                        if (reviewResponse.ok && review?.success) {
                            reviewed = true;
                            reviewScore = review.score;
                            if (review.findings?.length && review.score < 82) {
                                setStatusMessage({ type: 'info', text: 'Fixing what the check found' });
                                const repairResponse = await requestWithDeadline('/api/ai/design-copilot', {
                                    method: 'POST',
                                    body: JSON.stringify({
                                        // R196: the full request, and the findings in their own
                                        // field (they used to share the request's 1,800 characters).
                                        prompt: textToRun,
                                        repair: { findings: review.findings, summary: review.summary || '', failedItems: describeGaps(facts.checked, 10) },
                                        mode: 'edit',
                                        layers: result.layers,
                                        format: { w: format?.w || 1280, h: format?.h || 720, id: format?.id || selectedFormat },
                                        brandKit: briefKit,
                                        catalog: buildComponentCatalog(components),
                                        media: modelMedia.map(m => ({ id: m.id, name: m.name })),
                                        sourceFrameContext,
                                        sourceNarrativeContext,
                                    }),
                                }, 18_000);
                                const repairData = await repairResponse.json().catch(() => null);
                                if (repairResponse.ok && repairData?.success) {
                                    const refined = applyDesignOperations(result.layers, repairData.operations, { components, media, format, mode: 'edit', allowDelete, lockedKeys: repairLocks });
                                    if (refined.applied > 0) {
                                        facts = await checkFacts(refined.layers);
                                        result = { ...refined, layers: facts.layers, applied: result.applied + refined.applied, skipped: [...result.skipped, ...refined.skipped] };
                                        if (typeof setLayers === 'function') setLayers(result.layers);
                                        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                                        const refinedPreview = await capturePreview({ maxWidth: 1024, mime: 'image/jpeg', quality: 0.82 });
                                        if (refinedPreview) {
                                            try {
                                                const finalResponse = await requestWithDeadline('/api/ai/design-review', {
                                                    method: 'POST',
                                                    body: JSON.stringify({ preview: refinedPreview, brief: textToRun, narrativeContext: sourceNarrativeContext, format, brandKit: briefKit, layers: result.layers }),
                                                }, 30_000);
                                                const finalResult = await finalResponse.json().catch(() => null);
                                                if (finalResponse.ok && finalResult?.success) reviewScore = finalResult.score;
                                            } catch (finalReviewError) {
                                                // Keep the first successful critique and avoid claiming that
                                                // the entire visual-review pass failed after refinement.
                                                console.warn('[DesignStudioAiDirector] final visual review unavailable:', finalReviewError.message);
                                            }
                                        }
                                    }
                                }
                            }
                        } else {
                            qualityNote = ' I could not review the look this time.';
                        }
                    } catch (reviewError) {
                        console.warn('[DesignStudioAiDirector] visual review unavailable:', reviewError.message);
                        qualityNote = ' I could not review the look this time.';
                    }
                } else {
                    qualityNote = ' I could not review the look this time.';
                }
            }
            if (typeof setLayers === 'function') setLayers(result.layers);
            if (typeof setSelectedLayerIds === 'function' && result.selectIds.length) setSelectedLayerIds(result.selectIds.slice(0, 40));
            // R196: the reply is the checklist's result. ROKA never says "Done"
            // while a must item fails: it names what is missing.
            const checked = facts.checked;
            const gaps = describeGaps(checked, 3);
            const failedCount = checked.mustFailed.length;
            const headline = failedCount
                ? `Done except ${failedCount === 1 ? 'one' : failedCount}: ${gaps.join('; ')}.`
                : askedCount ? `Done. All ${askedCount} thing${askedCount === 1 ? '' : 's'} you asked for ${askedCount === 1 ? 'is' : 'are'} in place.`
                    : (data.message || 'Updated the design.');
            const looks = checked.standard.slice(0, 2).map(s => s.detail);
            const note = `${result.skipped.length ? ` Skipped: ${result.skipped.slice(0, 3).join(', ')}.` : ''}${result.warnings?.length ? ` Kept your size: ${result.warnings.slice(0, 2).join('; ')}.` : ''}${looks.length ? ` Worth a look: ${looks.join('; ')}.` : ''}`;
            const replyMessage = `${headline}${note}${qualityNote}${frameNote} One undo reverts it.`;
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
            const completion = await checkpoint({ status: 'done', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null,
                timelineAssetId,
                executionPlan: designExecutionPlan(data.operations, replyMessage),
                criteria: checklistRecord(checklist),
                verification: verificationRecord(checked, { reviewed, reviewScore }),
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
            setIsExecuting(false);
            setTimeout(() => setStatusMessage(null), 6000);
        }
    };

    const say = (text, extra = {}) => setHistory(prev => [...prev, { role: 'assistant', text, ...extra }]);

    /**
     * Build a carousel from the request and the user's pictures. When there
     * are fewer pictures than slides that need one, ask first (unless
     * `proceed`), offering Upload, fewer slides, or continue.
     */
    // The same request on every slide. Each slide is edited from ITS OWN layers
    // (the local parser first, then the AI, one call per slide), and the page
    // applies every slide at once as one undo. It used to edit the open slide
    // only, whatever the request said.
    const runOnAllSlides = async ({ text, ctx, allowDelete, editLocks, briefKit, checkpoint }) => {
        const slides = getSlides() || [];
        const components = [...(Array.isArray(customComponents) ? customComponents : []), ...STARTER_COMPONENTS];
        const media = (Array.isArray(mediaAssets) ? mediaAssets : []).filter(m => m?.url);
        setIsExecuting(true);
        const changed = {};
        const problems = [];
        try {
            for (let i = 0; i < slides.length; i++) {
                const slide = slides[i];
                setStatusMessage({ type: 'info', text: `Slide ${i + 1} of ${slides.length}...` });
                // Tier 1: the local parser, against this slide's layers.
                let slideLayers = slide.layers;
                const localCtx = {
                    ...ctx,
                    get layers() { return slideLayers; },
                    setLayers: (next) => { slideLayers = typeof next === 'function' ? next(slideLayers) : next; },
                    selectedLayerIds: [],
                    selectedLayerId: null,
                    setSelectedLayerIds: () => {},
                };
                let local = null;
                if (isShortCommand(text)) {
                    try { local = await executeDesignCommand(text, localCtx); } catch { local = null; }
                }
                const localOk = local?.success && Array.isArray(local.results) && local.results.length > 0
                    && !local.results.some(r => !r.success || /unrecognized/i.test(r.message || ''));
                if (localOk && slideLayers !== slide.layers) { changed[slide.id] = slideLayers; continue; }
                // Tier 2: the AI, editing this slide only.
                const res = await requestWithDeadline('/api/ai/design-copilot', {
                    method: 'POST',
                    body: JSON.stringify({
                        prompt: `${text}\n(This is slide ${i + 1} of ${slides.length}; apply the request to this slide.)`,
                        mode: 'edit',
                        layers: slide.layers,
                        selectedLayerId: null,
                        format: { w: format?.w || 1280, h: format?.h || 720, id: format?.id || selectedFormat },
                        brandKit: briefKit,
                        catalog: buildComponentCatalog(components),
                        media: media.slice(0, 20).map(m => ({ id: m.id, name: m.name })),
                    }),
                }, 24_000).catch(error => ({ ok: false, status: 0, json: async () => ({ error: error.message }) }));
                const data = await res.json().catch(() => null);
                if (res.status === 402) { problems.push(`slide ${i + 1}: ${data?.message || 'no AI operations left this month'}`); break; }
                if (!res.ok || !data?.success) { problems.push(`slide ${i + 1}: the AI could not be reached`); continue; }
                const result = applyDesignOperations(slide.layers, data.operations, { components, media, format, mode: 'edit', allowDelete, lockedKeys: editLocks, keepFontSizes: statedFontSizes(text).length > 0 });
                if (result.applied > 0) changed[slide.id] = result.layers;
                else problems.push(`slide ${i + 1}: nothing to change`);
            }
        } finally {
            setIsExecuting(false);
        }
        const count = Object.keys(changed).length;
        if (count === 0) {
            const message = `Nothing was changed on any slide.${problems.length ? ` ${problems.slice(0, 3).join('; ')}.` : ''}`;
            say(message, { success: false });
            setStatusMessage({ type: 'error', text: message });
            await checkpoint({ status: 'blocked', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null, retrySafe: true, stopReason: message, result: { success: false, verified: false, domain: 'design_studio', message } });
            return;
        }
        onEditAllSlides(changed);
        const message = `Changed ${count} of ${slides.length} slides.${problems.length ? ` Not changed: ${problems.slice(0, 3).join('; ')}.` : ''} One undo reverts all of them.`;
        say(message, { success: true });
        setStatusMessage({ type: 'success', text: message });
        setTimeout(() => setStatusMessage(null), 5000);
        await checkpoint({ status: 'done', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null, result: { success: true, verified: true, domain: 'design_studio', message } });
    };

    const runCarousel = async ({ text, slideCount, fromEditor = false, checkpoint = async () => {}, proceed = false, placement = null }) => {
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
            const result = await onGenerateCarousel({ topic: text, slideCount, images, media, placement: where || 'replace' });
            if (!result) {
                const message = 'The carousel could not be built. Nothing was changed. Try again.';
                say(message, { success: false });
                setStatusMessage({ type: 'error', text: message });
                await checkpoint({ status: 'blocked', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null, retrySafe: true, stopReason: message, result: { success: false, verified: false, domain: 'design_studio', message } });
                return;
            }
            const used = Array.isArray(result.usedImageIds) ? result.usedImageIds.length : 0;
            const message = `Built ${result.slides || slideCount} slides${images.length ? ` using ${used} of your ${images.length} picture${images.length === 1 ? '' : 's'}` : ''}.${result.switchedFormat ? ' Switched to the 1080 × 1350 carousel size.' : ''}`;
            say(message, { success: true });
            setStatusMessage({ type: 'success', text: message });
            setTimeout(() => setStatusMessage(null), 5000);
            await checkpoint({ status: 'done', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null,
                result: { success: true, verified: true, domain: 'design_studio', message } });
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
                <button type="submit" disabled={isExecuting || !promptText.trim()} aria-label={isExecuting ? 'ROKA is working' : 'Send message'}>
                    {isExecuting ? <Loader2 size={18} /> : <ArrowUp size={19} />}
                </button>
            </form>
        </section>
    );
}
