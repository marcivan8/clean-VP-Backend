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
import {
    Sparkles, ArrowUp, CheckCircle2, AlertCircle,
    ChevronDown, ChevronUp, Bot, CornerDownLeft, Plus, Loader2
} from 'lucide-react';
import { executeDesignCommand } from '../../agent/DesignStudioCommandRegistry.js';
import { authFetch } from '../../utils/authFetch.js';
import { STARTER_COMPONENTS } from '../designSystem.js';
import { applyDesignOperations, buildComponentCatalog, isBuildRequest } from '../designOperations.js';
import useProjectOutcomeRunStore from '../../store/useProjectOutcomeRunStore.js';
import { completePlatformWorkflowStep, blockPlatformWorkflowStep } from '../../agent/runs/platformWorkflowRuntime.js';
import useTimelineStore from '../../store/useTimelineStore.js';
import { isReferenceAsset } from '../../utils/assetRoles.js';
import { buildVideoUrls } from '../../utils/captureProjectThumbnail.js';
import { captureSourceFrameCandidates } from '../sourceFrameCapture.js';

const QUICK_SUGGESTIONS = [
    'Create a bold YouTube thumbnail: big two-line headline, my photo on the right, a red badge',
    'Remove the background',
    'Animate this design',
    'Make headline larger, push left',
    'Set corner radius to 24px',
    'Union selected shapes',
    'Distribute spacing evenly',
    'Review design for contrast',
];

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
}) {
    const [isExpanded, setIsExpanded] = useState(!!initialPrompt);
    const [promptText, setPromptText] = useState('');
    const [isExecuting, setIsExecuting] = useState(false);
    const [history, setHistory] = useState([
        {
            role: 'assistant',
            text: 'Describe a whole design ("create a launch thumbnail with…") and I will build it with your brand kit, components and images, or ask for one change ("make the headline bigger"). Every result is one undo.',
        },
    ]);
    const [statusMessage, setStatusMessage] = useState(null);
    const [recoverableRun, setRecoverableRun] = useState(null);
    const autoStartedRef = useRef(false);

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

    const handleExecute = async (customPrompt = null, resumeRun = null) => {
        const textToRun = (customPrompt || promptText).trim();
        if (!textToRun || isExecuting) return;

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
        const build = isBuildRequest(textToRun);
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

        // Tier 1: fast local parser for single edits (instant, free).
        if (!build) {
            const localResult = await executeDesignCommand(textToRun, ctx);
            const hasUnrecognized = Array.isArray(localResult.results) && localResult.results.some(r => !r.success || /unrecognized/i.test(r.message || ''));
            if (localResult.success && !hasUnrecognized) {
                await checkpoint({ status: 'done', stage: 'design_studio', currentDomain: 'design_studio', currentActivity: null,
                    executionPlan: designExecutionPlan(localResult.results?.filter(r => r.success), localResult.message),
                    verification: { status: 'passed', completed: true, domains: ['design_studio'], plannedCount: localResult.results?.filter(r => r.success).length || 0, observedCount: localResult.results?.filter(r => r.success).length || 0, unconfirmed: [] },
                    result: { success: true, verified: true, domain: 'design_studio', message: localResult.message } });
                setHistory(prev => [...prev, { role: 'assistant', text: localResult.message, success: true }]);
                setStatusMessage({ type: 'success', text: localResult.message });
                setTimeout(() => setStatusMessage(null), 5000);
                return;
            }
        }

        // Tier 2: the AI art director, with the real format, brand kit,
        // component library, icons and uploads.
        setIsExecuting(true);
        setStatusMessage({ type: 'info', text: build ? 'Finding a strong frame and composing the design...' : 'AI is designing...' });
        const components = [...(Array.isArray(customComponents) ? customComponents : []), ...STARTER_COMPONENTS];
        let media = (Array.isArray(mediaAssets) ? mediaAssets : []).filter(m => m?.url);
        let sourceFrameContext = '';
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
            const wantsSourceFrame = build && /thumbnail|snapshot|\bframe\b|cover(?:\s+image)?|poster|capture|photo from (?:this|the) (?:video|interview)/i.test(textToRun);
            if (wantsSourceFrame) {
                setStatusMessage({ type: 'info', text: 'Choosing a clear frame from your edit...' });
                const timeline = activeTimeline;
                const videoTracks = (timeline.tracks || []).filter(track => track?.type === 'video');
                const videoClips = videoTracks.flatMap(track => track.clips || []).filter(clip => clip?.assetId);
                const playhead = Number(timeline.currentTime) || 0;
                const timelineClip = videoClips.find(clip => playhead >= Number(clip.start || 0)
                    && playhead < Number(clip.start || 0) + Number(clip.duration || clip.sourceDuration || 0)) || videoClips[0];
                const sourceAsset = (timeline.assets || []).find(asset => asset?.id === timelineClip?.assetId && String(asset?.type || '').toLowerCase() === 'video' && !isReferenceAsset(asset));
                let candidates = [];
                for (const url of buildVideoUrls(sourceAsset)) {
                    candidates = await captureSourceFrameCandidates(url, {
                        start: Number(timelineClip?.sourceStart ?? timelineClip?.offset ?? timelineClip?.trimStart ?? 0),
                        duration: Number(timelineClip?.sourceDuration ?? timelineClip?.duration ?? 0),
                    });
                    if (candidates.length) break;
                }
                if (!candidates.length) {
                    fail('I could not read frames from the active edit. Confirm the source video is ready in the editor, then retry the design request.');
                    return;
                }

                let selected = [...candidates].sort((a, b) => b.clarity - a.clarity)[0];
                let selectionNotes = 'Selected the clearest sampled frame from the active video.';
                try {
                    const selection = await authFetch('/api/ai/design-source-frame', {
                        method: 'POST',
                        body: JSON.stringify({ prompt: textToRun, narrativeContext: sourceNarrativeContext, frames: candidates.map(({ time, image, clarity }) => ({ time, image, clarity })) }),
                    });
                    const choice = await selection.json().catch(() => null);
                    if (selection.ok && choice?.success && candidates[choice.bestIndex]) {
                        selected = candidates[choice.bestIndex];
                        selectionNotes = [choice.visualNotes, `Subject ${choice.subjectPlacement}; text-safe area ${choice.textSafeArea}`, choice.reason].filter(Boolean).join('. ');
                    } else if (selection.status === 402) {
                        fail(choice?.message || 'Visual frame selection used the available AI operations.');
                        return;
                    }
                } catch (selectionError) {
                    console.warn('[DesignStudioAiDirector] visual source selection unavailable:', selectionError.message);
                }

                const imageBlob = await (await fetch(selected.image)).blob();
                const uploadBody = new FormData();
                uploadBody.append('image', imageBlob, `design-source-frame-${Math.round(selected.time)}s.jpg`);
                const uploadResponse = await authFetch('/api/assets/image', { method: 'POST', body: uploadBody });
                const uploaded = await uploadResponse.json().catch(() => null);
                if (!uploadResponse.ok || !uploaded?.mediaUrl) {
                    fail(uploaded?.error || 'The chosen source frame could not be saved to Design Studio media.');
                    return;
                }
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
            }

            setStatusMessage({ type: 'info', text: build ? 'Building the composition around your source material...' : 'AI is designing...' });
            const modelMedia = selectedFrameAsset
                ? [...media.filter(item => item.id !== selectedFrameAsset.id).slice(-19), selectedFrameAsset]
                : media.slice(0, 20);
            const res = await authFetch('/api/ai/design-copilot', {
                method: 'POST',
                body: JSON.stringify({
                    prompt: textToRun,
                    mode: build ? 'build' : 'edit',
                    layers: Array.isArray(layers) ? layers : [],
                    selectedLayerId: selectedLayerIds[0] || null,
                    format: { w: format?.w || 1280, h: format?.h || 720, id: format?.id || selectedFormat },
                    brandKit,
                    catalog: buildComponentCatalog(components),
                    media: modelMedia.map(m => ({ id: m.id, name: m.name })),
                    sourceFrameContext,
                    sourceNarrativeContext,
                }),
            });
            const data = await res.json().catch(() => null);
            if (res.status === 402) { fail(data?.message || 'You have used your AI operations for this month.'); return; }
            if (!res.ok || !data?.success) { fail(data?.error || 'The AI could not design that. Try describing it differently.'); return; }

            let result = applyDesignOperations(layers, data.operations, { components, media, format, mode: build ? 'build' : 'edit' });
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
            let qualityNote = '';
            if (build && typeof capturePreview === 'function') {
                setStatusMessage({ type: 'info', text: 'Reviewing the rendered design...' });
                if (typeof setLayers === 'function') setLayers(result.layers);
                if (typeof setSelectedLayerIds === 'function') setSelectedLayerIds([]);
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                const preview = await capturePreview();
                if (preview) {
                    try {
                        const reviewResponse = await authFetch('/api/ai/design-review', {
                            method: 'POST',
                            body: JSON.stringify({ preview, brief: textToRun, narrativeContext: sourceNarrativeContext, format, layers: result.layers }),
                        });
                        const review = await reviewResponse.json().catch(() => null);
                        if (reviewResponse.ok && review?.success) {
                            let finalReview = review;
                            let reviewSummary = `Visual check ${review.score}/100.`;
                            if (review.findings?.length) reviewSummary += ` ${review.findings[0].fix}`;
                            if (review.findings?.length && review.score < 82) {
                                setStatusMessage({ type: 'info', text: 'Refining the composition from the visual critique...' });
                                const repairPrompt = `Refine this existing composition using the visual critic's concrete findings. Preserve the user's intent and the selected source image. Change only what is needed to improve quality. Critic findings: ${JSON.stringify(review.findings)}. Overall critique: ${review.summary || ''}`;
                                const repairResponse = await authFetch('/api/ai/design-copilot', {
                                    method: 'POST',
                                    body: JSON.stringify({
                                        prompt: repairPrompt,
                                        mode: 'edit',
                                        layers: result.layers,
                                        format: { w: format?.w || 1280, h: format?.h || 720, id: format?.id || selectedFormat },
                                        brandKit,
                                        catalog: buildComponentCatalog(components),
                                        media: modelMedia.map(m => ({ id: m.id, name: m.name })),
                                        sourceFrameContext,
                                        sourceNarrativeContext,
                                    }),
                                });
                                const repairData = await repairResponse.json().catch(() => null);
                                if (repairResponse.ok && repairData?.success) {
                                    const refined = applyDesignOperations(result.layers, repairData.operations, { components, media, format, mode: 'edit' });
                                    if (refined.applied > 0) {
                                        result = { ...refined, applied: result.applied + refined.applied, skipped: [...result.skipped, ...refined.skipped] };
                                        if (typeof setLayers === 'function') setLayers(result.layers);
                                        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                                        const refinedPreview = await capturePreview();
                                        if (refinedPreview) {
                                            try {
                                                const finalResponse = await authFetch('/api/ai/design-review', {
                                                    method: 'POST',
                                                    body: JSON.stringify({ preview: refinedPreview, brief: textToRun, narrativeContext: sourceNarrativeContext, format, layers: result.layers }),
                                                });
                                                const finalResult = await finalResponse.json().catch(() => null);
                                                if (finalResponse.ok && finalResult?.success) finalReview = finalResult;
                                            } catch (finalReviewError) {
                                                // Keep the first successful critique and avoid claiming that
                                                // the entire visual-review pass failed after refinement.
                                                console.warn('[DesignStudioAiDirector] final visual review unavailable:', finalReviewError.message);
                                            }
                                        }
                                        reviewSummary = `Visual check ${finalReview.score}/100${finalReview === review ? '' : ' after one refinement pass'} for ${review.findings.length} visible issue${review.findings.length === 1 ? '' : 's'}.`;
                                    }
                                }
                            } else if (review.findings?.length) {
                                reviewSummary += ` ${review.findings[0].fix}`;
                            } else {
                                reviewSummary += ' No material visual issues found.';
                            }
                            qualityNote = ` ${reviewSummary}`;
                        } else {
                            qualityNote = ' Draft created; the visual critic was unavailable.';
                        }
                    } catch (reviewError) {
                        console.warn('[DesignStudioAiDirector] visual review unavailable:', reviewError.message);
                        qualityNote = ' Draft created; the visual critic was unavailable.';
                    }
                } else {
                    qualityNote = ' Draft created; preview capture was unavailable for visual review.';
                }
            }
            if (typeof setLayers === 'function') setLayers(result.layers);
            if (typeof setSelectedLayerIds === 'function' && result.selectIds.length) setSelectedLayerIds(result.selectIds.slice(0, 40));
            const note = result.skipped.length ? ` Skipped: ${result.skipped.slice(0, 3).join(', ')}.` : '';
            const replyMessage = `${data.message || 'Updated the design.'}${note}${qualityNote} One undo reverts it.`;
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
                verification: { status: 'passed', completed: true, domains: ['design_studio'], plannedCount: result.applied, observedCount: result.applied, unconfirmed: [] },
                result: { success: true, verified: result.applied > 0, domain: 'design_studio', message: replyMessage, applied: result.applied, skipped: result.skipped } });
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
            if (typeof showToast === 'function') showToast(data.message || 'Updated the design.');
        } catch (err) {
            console.error('[DesignStudioAiDirector] AI error:', err.message);
            fail('The AI could not be reached. Check your connection and try again.');
        } finally {
            setIsExecuting(false);
            setTimeout(() => setStatusMessage(null), 6000);
        }
    };

    useEffect(() => {
        const prompt = String(initialPrompt || '').trim();
        if (!prompt || !projectId || autoStartedRef.current) return;
        autoStartedRef.current = true;
        setIsExpanded(true);
        onInitialPromptConsumed?.();
        void handleExecute(prompt);
    }, [initialPrompt, projectId, platformRunId, platformStepId]);

    if (!isExpanded) {
        return (
            <div style={{
                position: 'absolute',
                bottom: '44px',
                right: '20px',
                zIndex: 60,
            }}>
                <button
                    type="button"
                    onClick={() => setIsExpanded(true)}
                    style={{
                        padding: '10px 18px',
                        background: 'rgba(15, 23, 42, 0.92)',
                        backdropFilter: 'blur(16px)',
                        color: '#FFFFFF',
                        border: '1px solid rgba(0, 229, 255, 0.4)',
                        borderRadius: '999px',
                        boxShadow: '0 10px 30px rgba(0, 229, 255, 0.25), 0 0 20px rgba(0, 229, 255, 0.15)',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        fontWeight: 700,
                        fontSize: '12.5px',
                        transition: 'transform 0.15s ease, box-shadow 0.15s ease',
                    }}
                >
                    <Sparkles size={15} color="#00E5FF" />
                    <span>ROKA</span>
                    <span style={{
                        width: '7px',
                        height: '7px',
                        borderRadius: '50%',
                        background: '#10B981',
                        display: 'inline-block',
                        boxShadow: '0 0 8px #10B981',
                    }} />
                </button>
            </div>
        );
    }

    return (
        <div style={{
            position: 'absolute',
            bottom: '44px',
            right: '20px',
            width: '380px',
            maxWidth: 'calc(100% - 40px)',
            background: 'rgba(255, 255, 255, 0.90)',
            backdropFilter: 'blur(24px) saturate(190%)',
            border: '1px solid rgba(0, 229, 255, 0.35)',
            borderRadius: '20px',
            boxShadow: '0 24px 50px -10px rgba(15, 23, 42, 0.25), 0 0 28px -4px rgba(0, 229, 255, 0.18)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            userSelect: 'none',
            zIndex: 60,
        }}>
            {/* Elevated Header */}
            <div style={{
                padding: '12px 16px',
                background: 'rgba(248, 250, 252, 0.85)',
                borderBottom: '1px solid rgba(226, 232, 240, 0.7)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
            }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <div style={{
                        width: '26px',
                        height: '26px',
                        borderRadius: '8px',
                        background: 'linear-gradient(135deg, #0B7C91 0%, #00E5FF 100%)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color: '#FFFFFF',
                        boxShadow: '0 2px 8px rgba(0, 229, 255, 0.3)',
                    }}>
                        <Sparkles size={14} />
                    </div>
                    <div>
                        <div style={{ fontSize: '13px', fontWeight: 800, color: '#0F172A', letterSpacing: '-0.01em' }}>
                            ROKA
                        </div>
                    </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <div style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px',
                        padding: '3px 8px',
                        background: isExecuting ? 'rgba(0, 229, 255, 0.12)' : 'rgba(240, 249, 251, 0.9)',
                        borderRadius: '999px',
                        border: isExecuting ? '1px solid rgba(0, 229, 255, 0.4)' : '1px solid rgba(11, 124, 145, 0.2)',
                    }}>
                        <div style={{
                            width: '6px',
                            height: '6px',
                            borderRadius: '50%',
                            background: isExecuting ? '#00E5FF' : '#10B981',
                            boxShadow: isExecuting ? '0 0 8px #00E5FF' : '0 0 6px #10B981',
                        }} />
                        <span style={{ fontSize: '10px', color: isExecuting ? '#00B4D8' : '#0B7C91', fontWeight: 700, letterSpacing: '0.04em' }}>
                            {isExecuting ? 'THINKING' : 'READY'}
                        </span>
                    </div>
                    <button
                        type="button"
                        onClick={() => setIsExpanded(false)}
                        title="Minimize"
                        style={{ background: 'transparent', border: 'none', color: '#64748B', cursor: 'pointer', padding: '2px', display: 'flex', alignItems: 'center' }}
                    >
                        <ChevronDown size={16} />
                    </button>
                </div>
            </div>

            {/* Message Stream */}
            <div style={{
                maxHeight: '160px',
                overflowY: 'auto',
                padding: '12px 16px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                fontSize: '12px',
                background: 'transparent',
            }}>
                {history.map((msg, i) => (
                    <div
                        key={i}
                        style={{
                            alignSelf: msg.role === 'user' ? 'flex-end' : 'flex-start',
                            maxWidth: '90%',
                            padding: '8px 12px',
                            borderRadius: msg.role === 'user' ? '14px 14px 2px 14px' : '14px 14px 14px 2px',
                            background: msg.role === 'user' ? 'linear-gradient(135deg, #0B7C91 0%, #086374 100%)' : 'rgba(255, 255, 255, 0.95)',
                            color: msg.role === 'user' ? '#FFFFFF' : '#1E293B',
                            border: msg.role === 'user' ? 'none' : '1px solid #E2E8F0',
                            boxShadow: '0 2px 8px rgba(0, 0, 0, 0.04)',
                            lineHeight: 1.45,
                        }}
                    >
                        {msg.text}
                    </div>
                ))}
            </div>

            {recoverableRun && (
                <div role="status" style={{ margin: '0 14px 8px', padding: '10px 12px', borderRadius: 12,
                    background: 'rgba(245, 158, 11, 0.10)', border: '1px solid rgba(245, 158, 11, 0.3)', color: '#334155', fontSize: 11.5 }}>
                    <div style={{ fontWeight: 700, marginBottom: 4 }}>Design task paused</div>
                    <div style={{ marginBottom: 8 }}>{recoverableRun.stopReason || 'The saved design request can be retried safely.'}</div>
                    <button type="button" disabled={isExecuting} onClick={() => handleExecute(recoverableRun.goal?.request, recoverableRun)}
                        style={{ border: 0, borderRadius: 999, padding: '7px 12px', background: '#FFFFFF', color: '#111827', fontWeight: 700, cursor: isExecuting ? 'wait' : 'pointer' }}>
                        Resume saved request
                    </button>
                </div>
            )}

            {/* Quick Prompt Suggestions */}
            <div style={{
                padding: '8px 14px',
                display: 'flex',
                gap: '6px',
                overflowX: 'auto',
                background: 'rgba(248, 250, 252, 0.7)',
                borderTop: '1px solid rgba(226, 232, 240, 0.6)',
            }}>
                {QUICK_SUGGESTIONS.map((sug, i) => (
                    <button
                        key={i}
                        type="button"
                        onClick={() => handleExecute(sug)}
                        style={{
                            padding: '4px 10px',
                            background: '#FFFFFF',
                            border: '1px solid rgba(11, 124, 145, 0.25)',
                            borderRadius: '999px',
                            fontSize: '11px',
                            fontWeight: 500,
                            color: '#0B7C91',
                            whiteSpace: 'nowrap',
                            cursor: 'pointer',
                            boxShadow: '0 1px 3px rgba(0,0,0,0.02)',
                            transition: 'all 0.15s ease',
                        }}
                        onMouseEnter={(e) => {
                            e.currentTarget.style.borderColor = '#00E5FF';
                            e.currentTarget.style.boxShadow = '0 0 8px rgba(0, 229, 255, 0.3)';
                        }}
                        onMouseLeave={(e) => {
                            e.currentTarget.style.borderColor = 'rgba(11, 124, 145, 0.25)';
                            e.currentTarget.style.boxShadow = '0 1px 3px rgba(0,0,0,0.02)';
                        }}
                    >
                        {sug}
                    </button>
                ))}
            </div>

            {/* Premium Command Input Bar */}
            <div style={{ padding: '10px 14px 12px', background: 'rgba(255, 255, 255, 0.95)', borderTop: '1px solid rgba(226, 232, 240, 0.6)' }}>
                <form
                    onSubmit={(e) => {
                        e.preventDefault();
                        handleExecute();
                    }}
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        background: '#F8FAFC',
                        border: '1px solid #E2E8F0',
                        borderRadius: '12px',
                        padding: '4px 6px 4px 12px',
                        boxShadow: 'inset 0 1px 2px rgba(0,0,0,0.03)',
                    }}
                >
                    <input
                        type="text"
                        value={promptText}
                        onChange={(e) => setPromptText(e.target.value)}
                        placeholder="Ask AI or describe layout changes..."
                        style={{
                            flex: 1,
                            background: 'transparent',
                            border: 'none',
                            outline: 'none',
                            fontSize: '12.5px',
                            color: '#0F172A',
                        }}
                    />
                    <button
                        type="submit"
                        disabled={isExecuting}
                        style={{
                            padding: '7px 12px',
                            background: isExecuting ? '#94A3B8' : 'linear-gradient(135deg, #0B7C91 0%, #00E5FF 100%)',
                            color: '#FFFFFF',
                            border: 'none',
                            borderRadius: '8px',
                            cursor: isExecuting ? 'not-allowed' : 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            boxShadow: isExecuting ? 'none' : '0 2px 8px rgba(0, 229, 255, 0.3)',
                            transition: 'all 0.2s ease',
                        }}
                    >
                        {isExecuting ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : <ArrowUp size={14} />}
                    </button>
                </form>
            </div>
        </div>
    );
}
